import { usePreferSteer } from "../../lib/follow-up-behavior";
import { isPlatformPrimaryAccel } from "../../lib/keyboard-accel";
import { parseArtifactSlashCommand } from "@pwragent/shared/artifact-review";
import { useAccessReset } from "./CyberAccess";
import { cyberProgramStanding, isDaybreak, isRetiredDaybreakAlias, modelCyberPrograms, reviewCyberProgram, type CyberAccessProgram } from "@pwragent/shared/codex-daybreak";
import { useTokenMiserComposerConsent } from "./useTokenMiserComposerConsent";
import { codexAudioAttachmentLabel } from "@pwragent/shared/codex-audio";
import { transcriptImagePreviewUrl } from "@pwragent/shared/transcript-image-sources";
import type { CodexSkillProfile } from "@pwragent/shared/contracts/codex-skill-profiles";
import {
  formatProviderConcurrencyWaitLabel,
  type ProviderConcurrencyWaitState,
} from "@pwragent/shared/provider-automation-policy";
import { useComposerWorkspaceHandoffState } from "./useComposerWorkspaceHandoffState";
import {
  ComposerTerminalToggle,
  type ComposerTerminalToggleProps,
} from "./ComposerTerminalToggle";
import { useComposerSendPreparation } from "./useComposerSendPreparation";
import { useComposerScheduleMenu } from "./useComposerScheduleMenu";
import {
  codexSpeedOptions,
  codexSpeedSettings,
  selectedCodexSpeed,
  type CodexSpeed,
} from "@pwragent/shared/codex-speed";
import {
  buildProviderPickerEntries,
  modelProviderCatalogNote,
  openCodeProviderIdOfModel,
  parseProviderPickerValue,
  providerPickerValue,
} from "@pwragent/shared/provider-picker";
import { codexProviderIdOfModel } from "@pwragent/shared/codex-model-providers";
import { findModelOption, findOfferedModelOption } from "@pwragent/shared/model-menu";
import {
  UNAVAILABLE_MODEL_SWITCH_COST_NOTE,
  formatUnavailableModelRecoveryPrompt,
  parseUnavailableModelError,
} from "@pwragent/shared/unavailable-model";
import {
  navigationLaunchpadProviderKey,
  resolveDefaultLaunchpadExecutionMode,
} from "@pwragent/shared/contracts/navigation";
import { type BackendModelOption } from "@pwragent/shared/contracts/backend";
import { formatOwnerProviderLabel } from "../../lib/thread-provider-label";
import { formatDirectoryDisplayLabel } from "../../lib/scratch-workspace-labels";
import { useReviewCardStart, type ComposerReviewSetup } from "./useReviewCardStart";
import {
  ModelSettingsPicker,
  type ModelSettingsPickContext,
  type ModelSettingsPickerProps,
  type ModelSettingsSearchEntry,
} from "./ModelSettingsPicker";
import { modelSettingsSearchEntries } from "./model-settings-search";
import { AccessPicker } from "./AccessPicker";
import { useNewThreadRecents } from "./useNewThreadRecents";
import {
  newThreadRecentMatchesLaunchpad,
  newThreadRecents,
  type NewThreadRecent,
} from "../../lib/model-settings-recents";
import { FAST_MODE_OFF, MODEL_DEFAULT_EFFORT, splitEffortChoices } from "./model-settings-picker-model";
import { ThreadHandoffComposerBand } from "../federation/ThreadHandoffProgress";
import { mayContainLinearPastedImages } from "@pwragent/shared/linear-paste";
import { NativeVoiceBar, isNativeVoiceApi, threadVoiceTarget } from "../native-voice/NativeVoice";
import { ReviewLocationDropdown } from "./ReviewLocationDropdown";
import {
  ClaudeCodeReviewCommandPreview,
  ClaudeCodeReviewEffort,
  ReviewPullRequestModeChoice,
} from "./ReviewPullRequestSetControls";
import {
  hasLinearPastedImages,
  readLinearPastedImagesResponse,
  requestLinearPastedImages,
} from "./linear-pasted-images";
import { recordRendererUpdate, RendererUpdateEvent } from "../../lib/renderer-update-diagnostics";
import {
  EXPLICIT_REVIEW_PULL_REQUEST_URL,
  describeAttachedPullRequestLocalSync,
  findCheckedOutPullRequest,
  indexReviewWorkspacePullRequests,
  normalizePullRequestUrl,
  orderPullRequestSet,
  PULL_REQUEST_SET_MAX,
  pullRequestRepositoryKey,
  pullRequestSetLabel,
  reviewThreadForWorkspace,
  reviewWorkspacePullRequests,
  type ReviewWorkspacePullRequestIndex,
} from "../../../../shared/pull-request-review";
import { hydrateComposerDraft } from "./composer-draft-hydration";
import { findSharedSkillNames, isSharedSkillName } from "@pwragent/shared/skill-origin";
import { isPendingTurnId } from "@pwragent/shared/turn-placeholder";
import { resolveComposerThreadDestinations } from "./composer-thread-references";
import { contextWindowMoonFace } from "./context-window-moon";
import {
  applyContextWindowBudget,
  autoCompactionStatusLine,
  type ContextWindowBudget,
} from "./context-window-budget";
import { useContextMoonStyle, useEffectiveAutoCompactionRules } from "../../lib/context-moon-preferences";
import { isAutoCompactionActive, type ThreadAutoCompactionStatus } from "../../lib/thread-session-transitions";
import {
  getShortTermRateLimitResetAt,
  getRateLimitResetSendAt,
  RATE_LIMIT_RESET_BUFFER_MS,
  RATE_LIMIT_RESET_JITTER_MS,
} from "./rate-limit-schedule";
import { useLaunchpadComposerFocusHandoff } from "./useLaunchpadComposerFocusHandoff";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import {
  beginLaunchpadComposition,
  getLaunchpadComposerDestination,
  notifyLaunchpadDraftHandoff,
  resolveLaunchpadComposerScope,
  subscribeLaunchpadDraftHandoffs,
} from "./launchpad-composer-handoff";
import {
  buildLaunchpadComposerScopeKey,
  getEditableLaunchpadDirectoryKey,
  getEditableLaunchpadOwner,
  startsFromLaunchpad,
} from "./launchpad-composer-scope";
import {
  QueuedMessageInspector,
  QueuedMessagePreview,
  QueuedRowGrip,
  QueuedRowIconButton,
  QueuedRowPausedLabel,
  QueuedRowPositionLabel,
} from "./QueuedMessageInspector";
import { formatQueuedMessagePreviewPlainText } from "./queued-message-preview";
import {
  planQueuedTurnMove,
  queuedMoveAnchor,
  queuedReorderGroup,
  queuedTurnOwnerCanMove,
  requestOwnerQueuedTurnMove,
  settleQueuedTurnMove,
  withOwnerQueueEntryPosition,
} from "./queued-turn-move";
import {
  canPauseQueuedTurn,
  canResumeQueuedTurn,
  queuedTurnOwnerCanPause,
  setQueuedTurnPausedIn,
  withOwnerPause,
} from "./queued-turn-pause";
import {
  type QueuedReorderRow,
  useQueuedRowReorder,
} from "./useQueuedRowReorder";
import { notificationIncludesDraftContent, restoreQueuedMessage } from "./queued-message-content";
import { PLAN_NOT_APPLIED_TO_STEER, planModeForSend, withPlanMode } from "./composer-plan-mode";
import { PLAN_MODE_BACKENDS } from "@pwragent/shared/plan-review-replies";
import {
  Fragment,
  memo,
  type ReactNode,
  type ClipboardEvent,
  type Dispatch,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
  type RefObject,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import type { JSONContent } from "@tiptap/react";
import type {
  MoveThreadToMainCheckoutResponse,
  AppServerBackendKind,
  AppServerReviewTarget,
  AppServerSkillSummary,
  AppServerThreadImagePart,
  AppServerThreadEntry,
  AppServerTurnInputItem,
  CodexEnvironmentActionRun,
  CodexThreadEnvironmentRuntime,
  HandoffThreadWorkspaceRequest,
  ThreadWorkspaceHandoffStrategy,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  AppServerCollaborationModeRequest,
  CodexMcpInventoryDetail,
  ModelSettingsRecent,
  ReviewerSettings,
  RenderComposerPdfPreviewResponse,
  ReviewAfterAction,
  ReviewRunMode,
  SteerTurnDelivery,
} from "@pwragent/shared/contracts/agent";
import { antigravityModelPool, quotaDeadlineForPool, readAcpSelectedModel } from "@pwragent/shared/acp-quota";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  NavigationGitCommitSummary,
  NavigationLaunchpadDraft,
  NavigationLaunchpadFileAttachment,
  NavigationLaunchpadImageAttachment,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  DesktopApplicationDiscoveryCandidate,
  DesktopApplicationsSnapshot,
  DesktopChatReplyComposer,
  DesktopProviderModelDefaults,
} from "@pwragent/shared/contracts/settings";
import { deriveThreadAutoFix } from "./thread-auto-fix";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import { ComposerPrMenu } from "./ComposerPrMenu";
import {
  ComposerMenuCascade,
  ComposerMenuOwnerContext,
  isInsideComposerSubmenu,
} from "./ComposerMenuCascade";
import {
  ComposerRunMenuItems,
  ComposerRunSplit,
  type ComposerRunSplitProps,
} from "./ComposerRunSplit";
import { ComposerWhere, ComposerWhereSection } from "./ComposerWhere";
import { LaunchpadWorkspaceBar } from "./LaunchpadWorkspaceBar";
import type { ScheduledThreadAction, ScheduledThreadReviewPayload } from "@pwragent/shared/contracts/scheduled-thread-actions";
import {
  HANDOFF_TO_NEW_WORKTREE_UNSUPPORTED_MESSAGE,
} from "@pwragent/shared/contracts/normalized-app-server";
import { isSubthreadLaunchpadKey } from "@pwragent/shared/contracts/navigation";
import {
  buildReviewBranchOptions,
  findPreferredReviewWorkspaceCwd,
  findPrimaryReviewWorkspaceCwd,
} from "@pwragent/shared/review-branches";
import {
  formatThreadWorkspaceLabel,
  formatWorkspaceHandoffDirection,
  getPrimaryWorkspaceRepository,
  getThreadWorkspace,
  isThreadWorkspaceHandoffEligible,
  primaryWorkspacePullRequests,
  type ThreadWorkspace,
  type WorkspaceHandoffAvailability,
  type WorkspaceHandoffRequest,
} from "./thread-workspace";
import {
  parseCodexAsyncQuestionReply,
  summarizeCodexAsyncQuestionReply,
} from "@pwragent/shared/codex-async-questions";
import {
  readCodexEnvironmentActionRuns,
  withoutSupersededCodexEnvironmentActionRuns,
} from "@pwragent/shared/codex-environment-action-runs";
import { usageLimitProviderForBackend } from "@pwragent/shared/contracts/usage-activity";
import {
  AlertCircleIcon,
  ArrowUpIcon,
  BranchIcon,
  CheckIcon,
  ChevronUpIcon,
  CloseIcon,
  FileCodeIcon,
  FolderIcon,
  FolderPlusIcon,
  HistoryIcon,
  MoreVerticalIcon,
  PauseIcon,
  PencilIcon,
  PlanIcon,
  PlayIcon,
  PlusIcon,
  PullRequestIcon,
  StopIcon,
  SearchIcon,
  SubthreadIcon,
  ThreadIcon,
  TrashIcon,
  WorktreeIcon,
  CelestialIcon,
} from "../../icons";
import { AppIcon } from "../../components/AppIcon";
import { InstanceChip, InstanceGlyph } from "../federation/InstanceGlyph";
import { AgentThreadChip } from "../navigation/AgentThreadChip";
import { JumpPaletteRowTime } from "../navigation/JumpPaletteThreadRow";
import { isOutdatedOwnerError } from "../workspace-recovery/MissingWorktreeCard";
import { resolveLifecycleState } from "../pr-status/pr-chip-state";
import { filterAtReferenceCandidates } from "../../lib/instance-references";
import { ImageLightbox } from "../thread-detail/ImageLightbox";
import { openImageGallery } from "../thread-detail/ImageGalleryLayer";
import type { AppNoticeToastNotice } from "../notifications/AppNoticeToast";
import { formatBackendLabel } from "../../lib/backend-label";
import type { ComposerConfigurationPreview } from "../../lib/useComposerConfigurationPreview";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadProviderCommand } from "../../lib/useThreadSkills";
import { LaunchpadFirstTurnError, LaunchpadStartupCancelledError } from "../../lib/launchpad-creation-client";
import { BACKEND_SUMMARIES_REFRESH_EVENT } from "../../lib/useBackendSummaries";
import { prefersClaudeCodeReview, resolveReviewRunMode } from "../../lib/review-run-mode";
import { ReviewAutoFixSwitch } from "./ReviewAutoFixSwitch";
import { REVIEW_NEXT_STEP_OPEN_FINDINGS, reviewNextStepError, ReviewNextStepField, suggestsPullRequest, supportsReviewNextStep } from "./ReviewNextStepField";
import {
  orderReviewPullRequests,
  ReviewPullRequestPicker,
} from "./ReviewPullRequestPicker";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { handoffLockApproval, HandoffWorktreeLockNotice, useHandoffWorktreeLock } from "./HandoffWorktreeLockNotice";
import { applyScheduledActionProjection, isScheduledThreadAction } from "../../lib/useScheduledThreadActionProjection";
import {
  agentEventMatchesThread,
  threadSummaryIdentityKey,
} from "../../lib/federated-thread-events";
import { threadJobMonitorControl } from "../../lib/job-monitor-control";
import {
  formatExecutionModeLabel,
  getProviderAccessControl,
} from "../../lib/execution-mode";
import {
  formatAntigravityAccessStateLabel,
  launchpadPatchForProviderAccessOption,
  normalizeAntigravityAccessTarget,
  type ProviderAccessModeOption,
} from "@pwragent/shared/provider-access-mode";
import {
  backendDefaultModel as getDefaultModelOption,
  backendDefaultReasoningEffort as getDefaultReasoningEffort,
  backendReasoningEfforts as getReasoningEffortsForModel,
  backendReasoningEffortValue as getReasoningEffortValue,
} from "@pwragent/shared/model-defaults";
import { isSameWorktreeSubthreadLaunchpad } from "../../lib/subthread-launchpads";
import {
  buildDirectoryReferenceInsertText,
  buildFileReferenceTooltip,
  fileLabelFromPath,
  findDirectoryReferenceTrigger,
  listReferencedDirectories,
  normalizeDirectoryReferencePath,
} from "../../lib/directory-references";
import {
  describeHashReferenceThread,
  findHashReferenceTrigger,
  formatHashReferenceThreadLabel,
  formatHashReferenceThreadTooltip,
  isHashReferencePeerSearchOption,
  isHashReferenceQueryCold,
  retireHashReferenceQuery,
  HASH_ANCHOR_COLD_QUERY_LENGTH,
} from "../../lib/hash-references";
import { normalizeImageFile } from "../../lib/image-normalization";
import {
  AGENT_THREAD_CAPABILITIES,
  CODEX_AGENT_THREAD_CHANGE_NOTE,
  createDesktopAgentThread,
  formatAgentChangeStatus,
} from "../../lib/agent-thread";
import {
  usePullRequestLinks,
} from "../../lib/pull-request-links";
import {
  useThreadLinks,
} from "../../lib/thread-links";
import type { ThreadContextWindowState } from "../../lib/useThreadSessionState";
import { useComposerThreadSearch } from "./useComposerThreadSearch";
import { useExecutionModeSelection } from "../../lib/useExecutionModeSelection";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { isComposerTierFolded, type ComposerFoldTier } from "./composer-control-fold";
import { useComposerRowFold } from "./useComposerRowFold";
import {
  CodexSkillProfileControl,
  codexSkillProfileOptions,
  describeCodexSkillProfileSnapshot,
} from "./CodexSkillProfileControl";
import { useModalDialog } from "../../lib/useModalDialog";
import { AgentPresetDialog } from "./AgentPresetDialog";
import {
  portalViewportTop,
  useViewportTooltip,
} from "../../lib/useViewportTooltip";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useCloseOnOutsidePointer } from "../thread-todos/TodoFactMenu";
import {
  findSkillTrigger,
  hydrateSkillLabelsWithMarkdown,
  listMentionedSkills,
} from "../../lib/skill-mentions";
import {
  claudeCodeReviewCommand,
  claudeCodeReviewRepository,
  type ClaudeCodeReviewLevel,
  defaultClaudeCodeReviewLevel,
  formatReviewCommand,
  isBareClaudeCodeReviewCommand,
  parseReviewCommand,
} from "../../../../shared/review-command";
import {
  type ComposerInputChangeMetadata,
  type ComposerInputHandle,
  type ComposerSkillToken,
} from "./ComposerInputTypes";
import {
  adjustSkillTokenIndexesForTextChange,
  applySkillOriginVisibility,
  createComposerAtReferenceToken,
  createComposerDirectoryToken,
  createComposerFileToken,
  createComposerPullRequestToken,
  createComposerSkillToken,
  createComposerThreadToken,
  filterSkillAutocompleteCandidates,
  getComposerSkillTokensSignature,
  resolveComposerDirectoryTokens,
  resolveThreadSummaryReference,
  serializeDraftWithSkillTokens,
} from "./composer-mention-tokens";
import {
  formatPastedImageAlt,
  formatPastedImageName,
  getComposerFilesFromDataTransfer,
  hasAnyFiles,
  getAnimationPreservingImageType,
  readFileAsImageDataUrl,
  type ComposerImageFile,
} from "./composer-image-files";
import { HighlightedAutocompleteLabel } from "./HighlightedAutocompleteLabel";
import { EmojiAutocompleteList } from "./EmojiAutocompleteList";
import { useComposerEmojiAutocomplete } from "./useComposerEmojiAutocomplete";
import { useComposerAutocomplete, useComposerHashReferences } from "./useComposerAutocomplete";
import { useHashReferenceDismissal } from "./useHashReferenceDismissal";
import { HashReferencePickerHeader } from "./HashReferencePickerHeader";
import { SKILLS_UNAVAILABLE, SkillPickerHeader } from "./SkillPickerHeader";
import { ComposerErrorRail, type ComposerErrorEntry } from "./ComposerErrorRail";
import {
  clearScopedErrorSlot,
  createEmptyScopedErrorSlot,
  pruneScopedErrorSlot,
  readScopedErrorSlot,
  setScopedErrorSlot,
  type ScopedErrorSlot,
} from "./composer-error-state";
import {
  ComposerGoalConfirmation,
  ComposerGoalStrip,
  GOAL_ARGUMENT_HINT,
  parseGoalCommand,
  useComposerGoal,
} from "./ComposerGoal";
import { EnvironmentSetupRow, type EnvironmentSetupRowModel } from "./EnvironmentSetupRow";
import { LinkedTurnFailureMessage } from "../notifications/LinkedTurnFailureMessage";
import { turnFailureAcknowledgements, turnFailureScopeKey } from "../notifications/turn-failure-acknowledgements";
import {
  findComposerCompactCommand,
  findSlashCommandTrigger,
  isComposerCompactDraft,
  isComposerCompactSuggestion,
  normalizeSlashCommandName,
} from "./composer-slash-commands";
import {
  forkCommandCompletion,
  forkCommandHint,
  parseForkCommand,
  type ComposerForkCommand,
} from "./composer-fork-command";
import {
  backendDrawsCommandChips,
  describeLeadingCommand,
} from "./composer-command-chip";
import type { ThreadForkTurnTarget, ThreadWorkspaceMode, ThreadWorktreeAvailability } from "../../lib/subthread-launchpads";
import { ComposerTiptapInput } from "./ComposerTiptapInput";
import { ComposerPeekBar } from "./ComposerPeekBar";
import { ProjectDestinationCombobox } from "./ProjectDestinationCombobox";
import {
  LaunchpadMachineChip,
  type LaunchpadMachineControl,
} from "./LaunchpadMachineChip";
import {
  ComposerDropdown,
  useDismissableMenu,
} from "./ComposerDropdown";
import { providerPickerDropdownOptions, recentProviderState } from "./provider-picker-options";
import { ReferencePicker, type ReferencePickerFile } from "./ReferencePicker";
import { isSkillOriginShortcut, SkillOriginChip, useSkillOriginCard } from "./SkillOriginChip";
import { isDirectoryMissing } from "./DirectoryReferenceCard";
import { useComposerProjectFolders } from "./useComposerProjectFolders";
import { directoryLabelHints } from "../../lib/directory-label-hints";
import type { MoveProjectTarget } from "../navigation/MoveProjectDialog";
import { REMOTE_NATIVE_PICKER_TOOLTIP } from "./native-picker-boundary";
import {
  canPushToRemoteTarget,
  describeRemoteFilePushRefusal,
  describeRemoteFilePushTooltip,
  resolveRemoteFilePushTarget,
} from "./remote-file-push-availability";
import {
  useRemoteFileUploads,
  type RemoteFileUpload,
} from "./useRemoteFileUploads";
import { useFederationHealth } from "../../lib/useFederationHealth";
import { formatByteCount } from "../../lib/format-bytes";
import {
  EnvActionRunEntry,
  EnvActionRunsView,
  formatDurationMs,
  formatRunningDurationMs,
} from "../thread-detail/EnvActionRunsView";
import {
  deriveEnvironmentChoice,
  deriveThreadEnvironmentModel,
  resolveEnvironmentActionId,
  type EnvironmentSelection,
} from "../thread-detail/context-panels/details-model";
import { useEnvironmentSelection } from "../thread-detail/context-panels/environment-selection-store";
import { ActiveSubAgentsStrip } from "../thread-detail/ActiveSubAgentsStrip";
import { ActiveDecisionBatchesStrip } from "../thread-detail/ActiveDecisionBatchesStrip";
import { ActiveAutomationRunsStrip } from "../automations/ActiveAutomationRunsStrip";
import {
  buildThreadComposerScopeKey,
  createQueuedTurnId,
  getNextReleasableQueuedTurn,
  hasComposerDraftContent,
  reconcileComposerTokenMiserSend,
  useComposerDraftStore,
  type ComposerDraftSnapshot,
  type ComposerDraftStore,
  type ComposerPendingSteerSnapshot,
  type ComposerQueuedTurnSnapshot,
} from "./useComposerDraftStore";
import { useComposerMentionSources } from "./useComposerMentionSources";
import {
  COMMAND_NEEDS_OWN_TURN,
  describeSendDelivery,
  formatEnterShortcut,
  formatModifiedEnterShortcut,
  resolveEnterDelivery,
  TURN_NOT_IDENTIFIED,
  useSendDeliveryTooltip,
} from "./steer-shortcut";
import { useComposerPopoverClamp } from "./useComposerPopoverClamp";
import {
  BranchPicker,
  buildLaunchpadBranchPickerOptions,
  formatBranchRelativeTime,
  normalizeSelectableLaunchpadBranch,
  type LaunchpadBranchOption,
} from "./BranchPicker";
import { useOwnedComposerDraftStore } from "./useOwnedComposerDraftStore";
import { appendFileReferenceMarkdown, buildComposerPromptRecall } from "./composer-prompt-recall";
import { snapshotFromDraftRecord } from "./useDurableComposerDraftStore";
import { useComposerTip } from "./useComposerTip";
import { useComposerFocusRetention } from "./useComposerFocusRetention";
import { PendingSpinner } from "../../components/PendingSpinner";
import { NO_SPEECH_NOTICE, useComposerDictation } from "./useComposerDictation";
import { useComposerQuoteTarget } from "./composer-quote-targets";
import {
  composerSavePromptProject,
  slashCommandMatchesText,
  type SlashCommandSuggestion,
} from "./slash-command-suggestions";
import { SavePromptHost, TranscriptSavePromptContext } from "../saved-prompts/SavePrompt";
import { SlashPickerEmptyTab, SlashPickerTabs } from "./SlashPickerTabs";
import { SLASH_PICKER_LISTBOX_LABELS, slashPickerKeyAction } from "./slash-picker-tabs";
import { useSlashPickerSources } from "./useSlashPickerSources";
import { firstPromptField } from "./prompt-fields";
import {
  ComposerDictationButton,
  ComposerDictationFeedback,
  describeComposerDictationControl,
} from "./ComposerDictationFeedback";
import type { ActiveDictationProvider } from "../../../../shared/audio-transcription";

function isEditingOutsideComposer(): boolean {
  const focused = document.activeElement;
  return focused instanceof HTMLElement
    && focused.matches("input, textarea, select, [contenteditable='true']")
    && !focused.closest("form.composer");
}

function focusOnNextFrameIfUnmoved(
  focus: () => void,
  options?: {
    beforeFocus?: () => void;
    allowCurrent?: (current: Element) => boolean;
  },
): void {
  const origin = document.activeElement;
  requestAnimationFrame(() => {
    options?.beforeFocus?.();
    const current = document.activeElement;
    if (
      current
      && current !== document.body
      && current !== origin
      && !options?.allowCurrent?.(current)
    ) {
      return;
    }
    focus();
  });
}

export type { ComposerReviewSetup } from "./useReviewCardStart";

export type ComposerProps = {
  readTranscriptEntries?: () => readonly AppServerThreadEntry[];
  codexSkillProfiles?: readonly CodexSkillProfile[];
  onOpenProviderSettings?: (focus?: string) => void;
  onOpenCodexSkillProfiles?: () => void;
  activeTurnConfirmed?: boolean;
  activeTurnId?: string;
  addOptimisticReviewEntry?: (displayText: string) => string;
  bindOptimisticReviewEntryToTurn?: (id: string, turnId: string) => void;
  beginReviewSubmission?: () => (() => void) | undefined;
  addOptimisticUserMessage?: (
    text: string,
    imageParts?: AppServerThreadImagePart[],
    turnId?: string,
  ) => string;
  /**
   * Names the turn this composer's send opened, so the pending message
   * reconciles with the owner's copy even when the send path rewrote its text.
   */
  bindOptimisticUserMessageToTurn?: (id: string, turnId: string) => void;
  backends?: BackendSummary[];
  applications?: DesktopApplicationsSnapshot;
  /**
   * The All Machines window names the machine a reply runs on, since rows
   * from every machine share one list. It outranks the rotating tip.
   */
  replyMachineLabel?: string;
  /** Shows and hides this thread's integrated terminal panel. */
  integratedTerminal?: ComposerTerminalToggleProps;
  codexFastAllowed?: boolean;
  backgroundPrPollingEnabled?: boolean;
  prAutoDispatchAllowed?: boolean;
  /** `[git] watch_merge_builds`, for the PR menu's default. */
  watchMergeBuildsDefault?: boolean;
  providerModelDefaults?: Record<string, DesktopProviderModelDefaults>;
  desktopApi?: DesktopApi;
  composerCovered?: boolean;
  dictationAvailable?: boolean;
  dictationProvider?: ActiveDictationProvider;
  /**
   * Surface a transient app-level toast (image attachment limit reached,
   * pasted image rejected on a non-vision model). Plumbed up to the shared
   * AppNoticeToast stack in App.tsx.
   */
  onShowNotice?: (notice: AppNoticeToastNotice) => void;
  /**
   * Opens Move or Relink Project for a project whose folder is referenced
   * here: from a missing folder's card, and from the new-thread notice that
   * the launchpad's folder is gone.
   */
  onMoveProject?: (
    directory: MoveProjectTarget,
    returnFocus?: HTMLElement | null,
  ) => void;
  /** Show in Finder (or the platform's file manager) for a referenced folder. */
  onRevealPath?: (path: string, label: string) => void;
  onProviderSelected?: (
    backend: NavigationLaunchpadDraft["backend"],
  ) => BackendSummary | undefined | Promise<BackendSummary | undefined>;
  directory?: NavigationDirectorySummary;
  /**
   * Full set of currently-tracked directories from the navigation
   * snapshot. Used by the project picker (issue #223) to render the
   * "recent directories" list. Optional so tests / threads-only
   * surfaces don't have to provide it.
   */
  directories?: NavigationDirectorySummary[];
  /** Threads searchable from the inline `#` reference picker. */
  threads?: NavigationThreadSummary[];
  disabled?: boolean;
  /** A preview supplies labels for the disabled controls until the owner confirms this selection. */
  threadConfigurationReady?: boolean;
  threadConfigurationPreview?: ComposerConfigurationPreview;
  autoCompaction?: ThreadAutoCompactionStatus;
  contextWindow?: ThreadContextWindowState;
  composerImplementation?: DesktopChatReplyComposer;
  draftStore?: ComposerDraftStore;
  /**
   * A reply written outside the composer, such as an answer to an agent's
   * question. It takes the same start, steer, and queue paths as a typed
   * reply and leaves the operator's draft alone. Each id is sent once, and
   * `onReplySubmissionSettled` says whether the composer took it.
   */
  replySubmission?: {
    id: number;
    threadId: string;
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    text: string;
    /** Queue behind an active turn even when the backend supports steering. */
    busyBehavior?: "queue";
    /** True when submitted from a review card's Auto-fix / Fix control. */
    reviewFix?: boolean;
    /**
     * Plan mode for the turn this reply starts, as a plan card's Request
     * changes asks for. Dropped on a backend without Plan mode.
     */
    collaborationMode?: AppServerCollaborationModeRequest;
  };
  onReplySubmissionSettled?: (id: number, accepted: boolean) => void;
  /** The composer is sending this submission, so `settled` will follow. */
  onReplySubmissionTaken?: (id: number) => void;
  /**
   * Opens the `/review` panel from outside the composer, as a to-do card's
   * Start review does. The operator still picks the target and reviewer.
   * Each id opens the panel once.
   */
  reviewRequest?: {
    id: number;
    threadId: string;
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    todo?: ScheduledThreadReviewPayload["todo"];
    /** The card's title, shown on the panel so the two read as one task. */
    todoTitle?: string;
    /**
     * The pull request the card is for. When the thread has it attached, the
     * panel opens on it alone, whatever branch is checked out.
     */
    pullRequest?: string;
  };
  /** Clears a one-shot reviewRequest once the composer consumes or drops it. */
  onReviewRequestHandled?: (id: number) => void;
  /**
   * The to-do card whose review the open panel is setting up, or undefined
   * once the panel closes or belongs to no card. `start` is present while the
   * panel's Start review is enabled and on screen, so the card can start it
   * from the spot its own Start review was.
   */
  onReviewSetupChange?: (setup: ComposerReviewSetup | undefined) => void;
  /** An immediately submitted review started. The owner settles scheduled reviews. */
  onReviewStarted?: (threadKey: string, requestId?: number) => void;
  /**
   * Puts a prompt back in the composer, as a rewind does with the prompt it
   * removed. A draft in progress is parked in the recovery journal first.
   * Each id applies once.
   */
  draftRestore?: {
    id: number;
    threadId: string;
    backend: AppServerBackendKind;
    federationTarget?: FederationTarget;
    text: string;
    imageAttachments?: NavigationLaunchpadImageAttachment[];
    /**
     * `rewound-prompt` marks the composer with a Rewound prompt chip until it
     * is cleared. `rewound-prompt-undone` takes that prompt back out, parked
     * in the recovery journal, once its rewind is undone; `text` is ignored.
     */
    kind?: "rewound-prompt" | "rewound-prompt-undone";
  };
  /** Retire the restore request so a later composer mount cannot replay it. */
  onDraftRestoreHandled?: (id: number) => void;
  /**
   * Move focus from the request's origin to the matching Reply editor once
   * per id. Sidebar Escape can focus an editable draft while sending is disabled.
   */
  focusRequest?: { threadKey: string; id: number; origin: HTMLElement; trigger?: "sidebar-escape" };
  onFocusRequestHandled?: (id: number) => void;
  /**
   * Appends text to the named thread's draft, on a new line when the draft
   * is not empty, and focuses the input. It never sends: the operator reads
   * and sends the request. Each id applies once, when this composer shows
   * that thread and can take input.
   */
  composerInsertRequest?: { threadKey: string; id: number; text: string };
  onComposerInsertRequestHandled?: (id: number) => void;
  launchpad?: NavigationLaunchpadDraft;
  /** Which machine the launchpad starts its thread on, and how to move it. */
  launchpadMachine?: LaunchpadMachineControl;
  /**
   * Title-rail slot for the launchpad machine chip. When provided as an
   * element, the chip portals beside the backend chip where ThreadHeader
   * names the machine afterwards; `null` waits for that slot to attach;
   * `undefined` falls back to the Where panel.
   */
  launchpadMachineChipHost?: HTMLSpanElement | null;
  launchpadError?: string;
  onClearLaunchpadError?: () => void;
  launchpadConfigurationError?: string;
  onReloadLaunchpadConfiguration?: () => Promise<void>;
  launchpadMaterializing?: boolean;
  /**
   * Draft scope for a launchpad whose thread is starting. Defaults to the
   * directory's editable `launchpad:<directoryKey>` scope.
   */
  launchpadComposerScopeKey?: string;
  unavailableLabel?: string;
  unavailableReason?: string;
  unavailableTone?: "danger" | "warning";
  onActiveTurnIdChange?: (
    turnId?: string,
    options?: { expectedTurnId?: string; onlyIfUnconfirmed?: boolean; clearPendingStatus?: boolean },
  ) => void;
  fullAccessRiskWarningDismissed?: boolean;
  skillCatalogTargetKey?: string;
  onEnsureSkillsLoaded?: (options?: { force?: boolean; includeCommands?: boolean }) => void | Promise<void>;
  onDismissFullAccessRiskWarning?: () => Promise<void>;
  pendingRequestActive?: boolean;
  pendingUserInputActive?: boolean;
  onMaterializeLaunchpad?: (
    directoryKey: string,
    input?: AppServerTurnInputItem[],
    collaborationMode?: AppServerCollaborationModeRequest,
    reviewTarget?: AppServerReviewTarget,
    /**
     * Paths of tracked directories the draft references (`@`-inserted or
     * typed by hand). Linked to the new thread right after it is created.
     */
    extraDirectoryPaths?: string[],
    scheduledFor?: number,
  ) => Promise<void>;
  /** Discard this launchpad draft (the "Cancel" button next to "Start thread"). */
  onCancelLaunchpad?: (directoryKey: string) => void;
  onCancelLaunchpadStartup?: () => void;
  launchpadStartupCancelling?: boolean;
  launchpadStartupCancellable?: boolean;
  /**
   * Cancel this launchpad as its Cancel button does, asked from outside the
   * composer (a sub-thread draft row's menu). The composer must run it: its
   * unmount would otherwise save the draft it still holds back to the store.
   */
  launchpadCancelRequest?: { directoryKey: string; id: number };
  /** The source row's ×: start this sub-thread as an ordinary thread. */
  onDetachLaunchpadParent?: (directoryKey: string) => void;
  /** The source row's parent title: open the parent, keep this draft. */
  onSelectLaunchpadParent?: (launchpad: NavigationLaunchpadDraft) => void;
  onMoveEnvActionsToSidebar?: () => void;
  onDismissEnvActionRun?: (run: CodexEnvironmentActionRun) => void;
  onStopEnvActionRun?: (
    run: CodexEnvironmentActionRun,
    mode: "stop" | "terminate"
  ) => void;
  hiddenEnvActionRunIds?: ReadonlySet<string>;
  showEnvActionAnchors?: boolean;
  /** Environment setup progress or failure, as a row in the band. */
  environmentSetup?: EnvironmentSetupRowModel;
  onBeforeSendTurn?: () => void;
  onPendingStatusChange?: (
    status?: string,
    options?: {
      expectedTurnId?: string;
      preserveActiveTurn?: boolean;
      restoreActiveTurnStatus?: boolean;
    },
  ) => void;
  /**
   * The operator replied to this thread (sent a turn, or steered a running
   * one). The Attention lens treats this as its only unread-clearing signal,
   * because focusing a thread from a work queue must not empty the queue.
   */
  onUserRepliedToThread?: (thread: NavigationThreadSummary) => void;
  onRefreshNavigation?: () => Promise<void>;
  onForkThread?: (
    thread: NavigationThreadSummary,
    mode: ThreadWorkspaceMode,
    target?: ThreadForkTurnTarget,
  ) => Promise<boolean>;
  onCreateSubthread?: (
    thread: NavigationThreadSummary,
    mode: ThreadWorkspaceMode,
  ) => Promise<boolean>;
  readThreadWorktreeAvailability?: (thread: NavigationThreadSummary) => Promise<ThreadWorktreeAvailability>;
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
  onUpdateLaunchpad?: (
    directoryKey: string,
    patch: Partial<
      Pick<
        NavigationLaunchpadDraft,
        | "prompt"
        | "editorDocument"
        | "backend"
        | "codexModelProviderId"
        | "codexSkillProfileId"
        | "executionMode"
        | "model"
        | "reasoningEffort"
        | "serviceTier"
        | "fastMode"
        | "cyberAccessProgram"
        | "acpRuntime"
        | "tokenMiserEnabled"
        | "workMode"
        | "branchName"
        | "codexEnvironmentId"
        | "codexEnvironmentExecutionTarget"
        | "codexEnvironmentActionId"
        | "directoryLabel"
        | "directoryPath"
        | "imageAttachments"
        | "fileAttachments"
        | "agent"
        | "agentPresetId"
        | "agentDraftMcpSelection"
        | "mcpConnectionIds"
        | "mcpConnectionIdsFromDefaults"
      >
    >,
    options?: {
      stickySettingsChanged?: boolean;
      explicitModelSelection?: boolean;
      /** Whose draft this is, when the caller knows (see useThreadNavigation). */
      owner?: FederationTarget;
    }
  ) => Promise<void>;
  removeOptimisticMessage?: (id: string) => void;
  /**
   * Project-directory picker plumbing (issue #223). Optional — surfaces
   * that don't render a launchpad (read-only thread views) won't pass
   * these through and the picker won't render.
   */
  onSelectDirectoryFromPicker?: (directory: NavigationDirectorySummary) => void;
  onSelectNoDirectoryFromPicker?: () => void;
  onPickAndRegisterDirectory?: () => void;
  onPickAndAttachDirectoryToThread?: () => void;
  /**
   * Link draft-referenced directories to the thread the turn was sent to
   * (the launchpad path rides on `onMaterializeLaunchpad`'s
   * `extraDirectoryPaths` instead). The composer names the target thread
   * explicitly so a selection change while the send was in flight — or a
   * queued turn firing later — cannot attach to the wrong thread.
   * Fire-and-forget; failures must not block the turn.
   */
  onAttachDirectoryReferences?: (
    paths: string[],
    target: {
      backend: NavigationThreadSummary["source"];
      federationTarget?: FederationTarget;
      threadId: string;
    },
  ) => void;
  /**
   * "@ → Add directory…" / "+"-menu picker: opens the OS directory dialog,
   * registers the pick as a tracked directory WITHOUT navigating, and
   * resolves with its label/path so the composer can mint a reference chip
   * in place. Resolves undefined on cancel or failure (failures surface
   * via `pickDirectoryError`).
   */
  onPickDirectoryForReference?: () => Promise<
    { label: string; path: string } | undefined
  >;
  onClearPickDirectoryError?: () => void;
  onClearExecutionModeError?: () => void;
  onClearThreadModelSettingsError?: () => void;
  onClearSkillError?: () => void;
  onShowMcpInventory?: (detail: CodexMcpInventoryDetail) => void;
  /** `/lock [note]`: locks this thread. Rejects with the error to show. */
  onLockThread?: (note: string) => Promise<void>;
  /** `/artifact [query]`: opens the thread's artifact reviewer. */
  onOpenArtifactReviewer?: (query?: string) => void;
  onShowMcpAccess?: () => void;
  onShowRunningMonitors?: () => void;
  /** Managed connections this thread has selected, for the composer badge. */
  mcpConnectionCount?: number;
  pickDirectoryError?: string;
  pickingDirectory?: boolean;
  setExecutionModeError?: string;
  skillError?: string;
  skillLoading?: boolean;
  providerCommands?: ThreadProviderCommand[];
  skills: AppServerSkillSummary[];
  thread?: NavigationThreadSummary;
  workspaceActionsBlocked?: boolean;
  /** Opens Settings → Environments on this workspace. Omitted, or for a
   *  thread whose environment runs on another machine, the Environment menu
   *  offers no "Edit environments…". */
  onEditEnvironments?: (workspacePath: string) => void;
  /** Selected-thread Thinking state from useThreadSessionState. Do not rebuild it here. */
  threadBusy?: boolean;
  updatingExecutionMode?: ThreadExecutionMode;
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
  /**
   * Opens the handoff dialog from outside the composer: the Details tab's
   * folder menu asks here, so both use one dialog and one set of checks.
   */
  workspaceHandoffRequest?: WorkspaceHandoffRequest;
  /**
   * Which handoffs the composer would open now, so a control outside it
   * offers only those; undefined once the composer is gone.
   */
  onWorkspaceHandoffAvailabilityChange?: (availability: WorkspaceHandoffAvailability | undefined) => void;
  /** Handoff to Local that leaves the main checkout on its own branch. */
  onMoveThreadToMainCheckout?: (
    worktreePath: string,
    options?: { approvedLockReason?: string },
  ) => Promise<MoveThreadToMainCheckoutResponse>;
  onBeforeStartTurn?: (signal?: AbortSignal) => Promise<boolean>;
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
  onCancelThreadPrAutoDispatch?: (fingerprint: string) => Promise<void>;
  onSendThreadPrAutoDispatchNow?: (fingerprint: string) => Promise<void>;
  threadModelSettingsError?: string;
};

const providerCatalogsRefreshedThisSession = new Set<string>();

async function refreshProviderCatalogOnFirstSelection(
  desktopApi: DesktopApi | undefined,
  backend: AppServerBackendKind,
  federationTarget?: FederationTarget,
): Promise<void> {
  const key = JSON.stringify([federationTarget?.scope === "remote" ? federationTarget.instanceId : null, backend]);
  if (
    providerCatalogsRefreshedThisSession.has(key)
    || !desktopApi?.listBackends
  ) {
    return;
  }
  providerCatalogsRefreshedThisSession.add(key);
  try {
    await desktopApi.listBackends({
      includeUnavailable: true,
      federationTarget,
    });
    window.dispatchEvent(new Event(BACKEND_SUMMARIES_REFRESH_EVENT));
  } catch {
    providerCatalogsRefreshedThisSession.delete(key);
  }
}

type ComposerImageAttachment = NavigationLaunchpadImageAttachment;

type ComposerFileAttachment = NavigationLaunchpadFileAttachment;

type ComposerReferenceInspection = {
  filePaths: string[];
  pdfPaths: string[];
};

type ComposerReferencePathInspection = {
  isFile: boolean;
  isPdf: boolean;
};

type ComposerPdfPreview = Extract<
  RenderComposerPdfPreviewResponse,
  { unchanged: false }
>;

type ComposerPdfPreviewState =
  | { status: "loading" }
  | { message: string; status: "error" }
  | { preview: ComposerPdfPreview; refreshing: boolean; status: "ready" };

type ComposerPdfReference = {
  attachmentId?: string;
  label: string;
  path: string;
};

/** One expandable thumbnail in the attachment strip, as the lightbox shows it. */
type ComposerStripLightboxItem = {
  alt: string;
  caption?: string;
  dialogLabel?: string;
  key: string;
  src: string;
};

function imageStripItemKey(attachment: ComposerImageAttachment): string {
  return `image:${attachment.id}`;
}

function pdfStripItemKey(path: string): string {
  return `pdf:${path}`;
}

/** The strip's expandable thumbnails in the order it draws them. A PDF joins
 *  only once its page preview is ready, because until then it has no image. */
function composerStripLightboxItems(
  imageAttachments: readonly ComposerImageAttachment[],
  pdfReferences: readonly ComposerPdfReference[],
  pdfPreviewStates: ReadonlyMap<string, ComposerPdfPreviewState>,
): ComposerStripLightboxItem[] {
  const items: ComposerStripLightboxItem[] = imageAttachments.map(
    (attachment, index) => ({
      alt: formatPastedImageAlt(attachment, index),
      key: imageStripItemKey(attachment),
      src: attachment.url,
    }),
  );
  for (const reference of pdfReferences) {
    const state = pdfPreviewStates.get(reference.path);
    if (state?.status !== "ready") {
      continue;
    }
    items.push({
      alt: `Page 1 preview of ${reference.label}`,
      caption: `${reference.label} · Page 1 of ${state.preview.pageCount}`,
      dialogLabel: `PDF preview: ${reference.label}`,
      key: pdfStripItemKey(reference.path),
      src: state.preview.dataUrl,
    });
  }
  return items;
}

const EMPTY_COMPOSER_REFERENCE_INSPECTION: ComposerReferenceInspection = {
  filePaths: [],
  pdfPaths: [],
};

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return value instanceof Promise;
}

/**
 * Maximum number of image attachments allowed on a single message. No
 * provider currently advertises its own per-message image limit, so this is
 * the default cap; if a backend ever reports one, prefer the smaller value.
 */
const MAX_COMPOSER_IMAGE_ATTACHMENTS = 5;

/**
 * Maximum number of path-only file references on a single message. Higher
 * than the image cap because references are a few bytes of text each — the
 * limit only guards against an accidental mass drop.
 */
const MAX_COMPOSER_FILE_ATTACHMENTS = 20;


type QueuedTurnDraft = {
  id: string;
  waitingForScheduledActionId?: string;
  steerWhenReady?: boolean;
  steerDelivery?: "sending" | "accepted";
  backendQueuePending?: boolean;
  queueEntryId?: string;
  model?: string;
  /** See `ComposerQueuedTurnSnapshot.pendingMove`. */
  pendingMove?: { beforeQueueEntryId?: string; requestId?: number };
  scheduledActionId?: string;
  /** See `ComposerQueuedTurnSnapshot.reviewTodoId`. */
  reviewTodoId?: string;
  failedScheduledActionId?: string;
  errorMessage?: string;
  manualReleaseRequired?: boolean;
  holdReason?: string;
  concurrencyWait?: ProviderConcurrencyWaitState;
  paused?: boolean;
  pauseRevision?: number;
  title?: string;
  reviewFix?: boolean;
  input?: AppServerTurnInputItem[];
  /** Plan mode captured when the message was queued, sent on release. */
  collaborationMode?: AppServerCollaborationModeRequest;
  imageAttachments: ComposerImageAttachment[];
  fileAttachments: ComposerFileAttachment[];
  scheduledSendAt?: number;
  reviewCommand?: {
    reviewer?: ReviewerSettings;
    cwd?: string;
    displayText: string;
    runMode?: ReviewRunMode;
    afterReview?: ReviewAfterAction;
    continuation?: string;
    codeReviewLevel?: ClaudeCodeReviewLevel;
    target: AppServerReviewTarget;
  };
  text: string;
};

type PendingSteerDraft = QueuedTurnDraft & {
  clearComposerDraftOnAdmission?: boolean;
  /** `"now"` interrupts the running response; absent steers at the next boundary. */
  delivery?: "now";
  expectedTurnId: string;
  status: "pending" | "queued" | "steering";
};

function scheduledActionFailureMessage(action: {
  errorMessage?: string;
  status: string;
}): string | undefined {
  return action.status === "failed"
    ? action.errorMessage ?? "The scheduled action could not be dispatched."
    : undefined;
}

type ComposerTurnPayload = {
  displayText: string;
  imageParts: AppServerThreadImagePart[];
  input: AppServerTurnInputItem[];
};

type DeletedSkillTokenHistoryEntry = {
  draft: string;
  selectionStart: number;
  skillTokens: ComposerSkillToken[];
};

type RecoveryLookupRequest = {
  lookupId: number;
  scopeKey: string;
  version: number;
};

type PendingProgrammaticComposerChange = {
  expectedDraft: string;
  expectedSkillTokensSignature: string;
  staleDraft: string;
  staleSkillTokensSignature: string;
};

type ModelOption = NonNullable<
  NonNullable<BackendSummary["launchpadOptions"]>["models"]
>[number];


type ReviewTargetChoice = AppServerReviewTarget["type"];

type ReviewConfigState = {
  /**
   * The checked attached pull requests, in list order. Each gets its own
   * review, queued behind each other, unless `pullRequestsTogether` reviews
   * them as one.
   */
  pullRequestUrls?: string[];
  /** Several checked pull requests are one combined review. */
  pullRequestsTogether?: boolean;
  /** Claude Code's `/code-review` effort; unset is the panel's default. */
  codeReviewLevel?: ClaudeCodeReviewLevel;
  /** The branch Claude Code's Branch target reviews; unset is the checkout's. */
  codeReviewBranch?: string;
  /** The file or folder Claude Code's Path target reviews. */
  codeReviewPath?: string;
  branch: string;
  branchSource?: "auto" | "user";
  commit: string;
  customInstructions: string;
  /**
   * Explicitly picked reviewer. Undefined means the review inherits the
   * thread's own provider/model/reasoning — the row reads the thread's values
   * either way, so the reset control is what signals divergence. Lives on the
   * panel's state so it clears whenever the panel closes: a reviewer override
   * applies to one review, never to the thread.
   */
  reviewer?: ReviewerSettings;
  /** One-shot to-do review request id that opened this panel, kept after the prop clears. */
  reviewRequestId?: number;
  reviewTodo?: ScheduledThreadReviewPayload["todo"];
  /** The title of the card that opened this panel. */
  reviewTodoTitle?: string;
  runMode: ReviewRunMode;
  runModeChosen?: boolean;
  /**
   * The operator's Auto-fix findings choice for this review. Unset follows
   * Settings -> General -> Reviews. Like a reviewer override, a choice lasts
   * for this one review.
   */
  waitAfterReview?: boolean;
  /** What the thread does after this review, as typed. */
  nextStep?: string;
  target?: ReviewTargetChoice;
  workspaceCwd?: string;
};

type ReviewWorkspaceOption = {
  cwd: string;
  key: string;
  label: string;
  path: string;
};


const SCHEDULED_SEND_OPTIONS = [
  { label: "Send in 15m", delayMs: 15 * 60_000 },
  { label: "Send in 30m", delayMs: 30 * 60_000 },
  { label: "Send in 1h", delayMs: 60 * 60_000 },
  { label: "Send in 2h", delayMs: 2 * 60 * 60_000 },
  { label: "Send in 5h", delayMs: 5 * 60 * 60_000 },
] as const;

type ScheduledSendMenuOption = {
  delayMs?: number;
  label: string;
  description?: string;
  rateLimitResetAt?: number;
};

const globalQueuedTurnReleaseScopeKeys = new Set<string>();

function getFutureScheduledSendAt(
  scheduledSendAt: number | undefined,
  now = Date.now(),
): number | undefined {
  if (typeof scheduledSendAt !== "number" || !Number.isFinite(scheduledSendAt)) {
    return undefined;
  }
  return scheduledSendAt > now ? scheduledSendAt : undefined;
}

function formatScheduledSendCountdown(
  scheduledSendAt: number,
  now = Date.now(),
): string {
  return formatRunningDurationMs(Math.max(0, scheduledSendAt - now));
}

const SLASH_COMMANDS: SlashCommandSuggestion[] = [
  {
    id: "review-current",
    label: "/review",
    insertText: "/review",
    description: "Review current staged, unstaged, and untracked changes",
    source: "pwragent",
    sourceLabel: "PwrAgent",
  },
];

// One plain entry: the parameters are taught by the muted hint the input draws
// after "/fork ", not by a row per flag combination.
const FORK_SLASH_COMMAND: SlashCommandSuggestion = {
  id: "fork",
  label: "/fork",
  insertText: "/fork",
  description: "Fork a new child thread, with or without history",
  source: "pwragent",
  sourceLabel: "PwrAgent",
};

const LOCK_SLASH_COMMAND: SlashCommandSuggestion = {
  id: "thread-lock",
  label: "/lock",
  insertText: "/lock",
  description: "Lock this thread, with an optional note on why",
  source: "pwragent",
  sourceLabel: "PwrAgent",
};

const ARTIFACT_SLASH_COMMAND: SlashCommandSuggestion = {
  id: "artifact-review",
  label: "/artifact",
  aliases: ["artifacts"],
  insertText: "/artifact",
  description: "Review artifacts created in this thread",
  source: "pwragent",
  sourceLabel: "PwrAgent",
};

/** The note of a `/lock [note]` draft, or undefined for any other draft. */
function parseLockCommandNote(draft: string): string | undefined {
  const match = /^\/lock(?:\s+([\s\S]*))?$/i.exec(draft.trim());
  return match ? match[1] ?? "" : undefined;
}

const CODEX_MCP_SLASH_COMMANDS: SlashCommandSuggestion[] = [
  {
    id: "codex-mcp",
    label: "/mcp",
    insertText: "/mcp",
    description: "List MCP tools and authentication status",
    source: "pwragent",
    sourceLabel: "Codex",
  },
  {
    id: "codex-mcp-verbose",
    label: "/mcp verbose",
    insertText: "/mcp verbose",
    description: "List MCP tools, resources, and resource templates",
    source: "pwragent",
    sourceLabel: "Codex",
  },
];

function resolveLocalThreadSlashState(
  isLaunchpad: boolean,
  thread: NavigationThreadSummary | undefined,
  onLockThread: ((note: string) => Promise<void>) | undefined,
  onOpenArtifactReviewer: ((query?: string) => void) | undefined,
  draft: string,
): {
  supportsLockCommand: boolean;
  supportsArtifactCommand: boolean;
  lockCommandNote: string | undefined;
  artifactCommand: { query: string } | undefined;
} {
  const supportsLockCommand =
    !isLaunchpad
    && Boolean(thread)
    && Boolean(onLockThread)
    && (thread?.federation?.capabilities?.includes("turn_control") ?? true);
  const supportsArtifactCommand =
    !isLaunchpad && Boolean(thread) && Boolean(onOpenArtifactReviewer);
  return {
    supportsLockCommand,
    supportsArtifactCommand,
    lockCommandNote: supportsLockCommand ? parseLockCommandNote(draft) : undefined,
    artifactCommand: supportsArtifactCommand ? parseArtifactSlashCommand(draft) : undefined,
  };
}

function buildComposerSlashCommandSuggestions(params: {
  providerCommands?: readonly ThreadProviderCommand[];
  backends?: BackendSummary[];
  localGoalThreadId?: string;
  goalSupported?: boolean;
  supportsReview: boolean;
  supportsMcpInventory: boolean;
  supportsForkOrSubthread: boolean;
  supportsLockCommand: boolean;
  supportsArtifactCommand: boolean;
}): SlashCommandSuggestion[] {
  const commands =
    params.providerCommands?.filter((command) =>
      command.backend !== "codex" || command.name.replace(/^\//, "") !== "goal"
      || (params.localGoalThreadId && params.goalSupported !== false)
    ).map((command) => providerCommandToSlashSuggestion(command, params.backends)) ?? [];
  const localCommands = params.supportsReview ? [...SLASH_COMMANDS] : [];
  if (params.supportsMcpInventory) {
    localCommands.push(...CODEX_MCP_SLASH_COMMANDS);
  }
  if (params.supportsForkOrSubthread) {
    localCommands.push(FORK_SLASH_COMMAND);
  }
  if (params.supportsLockCommand) {
    localCommands.push(LOCK_SLASH_COMMAND);
  }
  if (params.supportsArtifactCommand) {
    localCommands.push(ARTIFACT_SLASH_COMMAND);
  }
  return [...localCommands, ...commands];
}

function providerCommandToSlashSuggestion(
  command: ThreadProviderCommand,
  backends: BackendSummary[] = [],
): SlashCommandSuggestion {
  const commandName = normalizeSlashCommandName(command.name);
  const sourceLabel = command.backend === "codex" && commandName === "goal"
    ? "Codex"
    : command.backend ? formatBackendLabel(command.backend, backends) : "Provider";
  return {
    id: `provider:${command.backend ?? "unknown"}:${command.name}`,
    label: `/${commandName}`,
    insertText: `/${commandName}`,
    description: command.description ?? "Provider command",
    aliases: command.aliases?.map(normalizeSlashCommandName),
    skill: command.skill,
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
    source: "provider",
    sourceLabel,
  };
}

const REVIEW_TARGET_OPTIONS: Array<{
  description: string;
  label: string;
  target: ReviewTargetChoice;
}> = [
  {
    target: "baseBranch",
    label: "Base branch",
    description: "Compare this branch with a base branch",
  },
  {
    target: "uncommittedChanges",
    label: "Current changes",
    description: "Review staged, unstaged, and untracked files",
  },
  {
    target: "pullRequest",
    label: "Attached PR",
    description: "Review a pull request at its published head",
  },
  {
    target: "commit",
    label: "Commit",
    description: "Review one commit by SHA",
  },
  {
    target: "custom",
    label: "Custom",
    description: "Review using custom instructions",
  },
];

/** The targets Claude Code's `/code-review` takes, in its own words. */
const CLAUDE_CODE_REVIEW_TARGET_OPTIONS: typeof REVIEW_TARGET_OPTIONS = [
  {
    target: "uncommittedChanges",
    label: "Current changes",
    description: "Claude Code's current diff",
  },
  {
    target: "pullRequest",
    label: "Attached PR",
    description: "Review pull requests by number",
  },
  {
    target: "branch",
    label: "Branch",
    description: "Review a branch's changes",
  },
  {
    target: "path",
    label: "Path",
    description: "Review one file or folder",
  },
];

/**
 * The `/code-review` commands a Claude Code review sends: one, or one per
 * pull request reviewed separately. A problem is the builder's refusal.
 */
function claudeCodeReviewCommands(params: {
  target: AppServerReviewTarget | undefined;
  separately: boolean;
  level: ClaudeCodeReviewLevel;
  repository?: string;
  /** Auto-fix, which Claude Code runs as its own `--fix`. */
  fix: boolean;
}): { commands: string[]; problem?: string } {
  const { target } = params;
  if (!target) return { commands: [] };
  try {
    const targets: AppServerReviewTarget[] = params.separately && target.type === "pullRequests"
      ? target.pullRequests.map((member) => ({ type: "pullRequest", url: member.url }))
      : [target];
    return {
      commands: targets.map((each) => claudeCodeReviewCommand({
        target: each,
        level: params.level,
        ...(params.repository ? { repository: params.repository } : {}),
        fix: params.fix,
      })),
    };
  } catch (error) {
    return { commands: [], problem: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Resolve what the reviewer chips display. With no override the row mirrors
 * the thread's own settings; with one, every value resolves against the picked
 * provider's catalog so a model from the thread's provider can never leak into
 * another provider's review.
 *
 * A thread whose own provider cannot run reviews (Claude) has no settings to
 * mirror. The row then defaults to the first provider that can, on that
 * provider's own defaults, and `fallback` tells submit to send it.
 */
function resolveReviewerSelection(params: {
  backends?: BackendSummary[];
  override?: ReviewerSettings;
  reviewerBackends: BackendSummary[];
  threadBackend?: AppServerBackendKind;
  threadCyberProgram?: CyberAccessProgram;
  threadModel?: string;
  threadReasoningEffort?: string;
}): {
  backend?: AppServerBackendKind;
  cyberAccessProgram?: CyberAccessProgram;
  fallback: boolean;
  model?: ModelOption;
  reasoningEffort?: string;
  summary?: BackendSummary;
} {
  const threadSummary = params.backends?.find(
    (candidate) => candidate.kind === params.threadBackend,
  );
  const fallbackSummary =
    !params.override
    && threadSummary
    && threadSummary.capabilities.startReview !== true
      ? params.reviewerBackends.find(
          (candidate) => candidate.kind !== params.threadBackend,
        )
      : undefined;
  const backendKind =
    params.override?.backend ?? fallbackSummary?.kind ?? params.threadBackend;
  const summary = params.backends?.find(
    (candidate) => candidate.kind === backendKind,
  );
  const models = summary?.launchpadOptions?.models ?? [];
  const requestedModel = params.override
    ? params.override.model
    : fallbackSummary ? undefined : params.threadModel;
  const model =
    findModelOption(models, requestedModel)
    ?? getDefaultModelOption(summary);
  const requestedReasoning = params.override
    ? params.override.reasoningEffort
    : fallbackSummary ? undefined : params.threadReasoningEffort;
  return {
    backend: backendKind,
    // The owner applies the same rule to a review that names no program.
    cyberAccessProgram: backendKind === "codex"
      ? reviewCyberProgram({
          chosen: params.override?.cyberAccessProgram,
          threadProgram: params.threadBackend === "codex" ? params.threadCyberProgram : undefined,
          sameModel: !params.override?.model || params.override.model === params.threadModel,
          model,
        })
      : undefined,
    fallback: Boolean(fallbackSummary),
    model,
    reasoningEffort: getReasoningEffortValue(summary, model, requestedReasoning),
    summary,
  };
}

function buildReviewBranchPickerOptions(params: {
  directory?: NavigationDirectorySummary;
  thread?: NavigationThreadSummary;
}): LaunchpadBranchOption[] {
  const details =
    params.directory?.gitStatus?.baseBranchDetails ??
    params.directory?.gitStatus?.branchDetails ??
    [];
  const detailByName = new Map(details.map((detail) => [detail.name, detail]));
  const currentBranch = normalizeSelectableLaunchpadBranch(
    params.thread?.gitBranch ??
      params.thread?.observedGitBranch ??
      params.directory?.gitStatus?.currentBranch,
  );
  const defaultBranch = normalizeSelectableLaunchpadBranch(
    params.directory?.gitStatus?.defaultBranch,
  );

  return buildReviewBranchOptions(params).map((name) => {
    const detail = detailByName.get(name);
    return {
      name,
      lastCommitAt: detail?.lastCommitAt,
      inUse: detail?.inUse,
      current: currentBranch ? name === currentBranch : false,
      isDefault: defaultBranch ? name === defaultBranch : false,
    };
  });
}

function buildReviewCommitOptions(
  directory?: NavigationDirectorySummary,
): NavigationGitCommitSummary[] {
  return (directory?.gitStatus?.recentCommits ?? []).slice(0, 20);
}

/**
 * Projects outside the thread's linked directories that hold a checkout of
 * an attached PR's repository. An agent can attach a PR from another
 * repository without linking a checkout of it; the PR is still reviewable in
 * any local checkout of that repository.
 */
function buildUnlinkedReviewWorkspaceOptions(params: {
  coveredPullRequestUrls: Set<string>;
  directories?: NavigationDirectorySummary[];
  seen: Set<string>;
  thread?: NavigationThreadSummary;
}): ReviewWorkspaceOption[] {
  const wanted = new Set(
    (params.thread?.prs ?? [])
      .filter((pr) =>
        !params.coveredPullRequestUrls.has(pr.url)
        && EXPLICIT_REVIEW_PULL_REQUEST_URL.test(pr.url)
      )
      .map(pullRequestRepositoryKey),
  );
  const options: ReviewWorkspaceOption[] = [];
  for (const directory of params.directories ?? []) {
    const cwd = directory.path?.trim();
    const repository = directory.gitStatus?.originRepository?.trim().toLowerCase();
    if (
      directory.kind !== "directory"
      || directory.localAvailability
      || !cwd
      || !repository
      || !wanted.has(repository)
      || [...params.seen].some((seenCwd) => reviewWorkspacePathMatches(seenCwd, cwd))
    ) {
      continue;
    }
    params.seen.add(cwd);
    options.push({
      cwd,
      key: `${directory.key}:${cwd}`,
      label: directory.label.trim() || cwd,
      path: cwd,
    });
  }
  return options;
}

function soleOpenReviewPullRequest(prs: readonly PrSummary[]): PrSummary | undefined {
  const open = prs.filter((pr) => resolveLifecycleState(pr) === "open");
  return open.length === 1 ? open[0] : undefined;
}

/** Attached pull requests the selected workspace can review and its default. */
function reviewPullRequestsFor(params: {
  cwd?: string;
  directory?: NavigationDirectorySummary;
  thread?: NavigationThreadSummary;
  index?: ReviewWorkspacePullRequestIndex;
}): {
  candidates: PrSummary[];
  checkedOut?: PrSummary;
  defaultPullRequest?: PrSummary;
  unavailableReason?: string;
} {
  // A target the owner would refuse is not a choice worth drawing, so the
  // candidate list carries only the URL shape it accepts.
  const attached = reviewWorkspacePullRequests(params)
    .filter((pr) => EXPLICIT_REVIEW_PULL_REQUEST_URL.test(pr.url));
  if (params.thread?.codexEnvironmentRuntime?.executionTarget === "remote") {
    // Resolving a pull request target fetches its commits into a checkout,
    // which a remote execution workspace does not have. Say so rather than
    // dropping the row silently when the thread does have pull requests.
    return {
      candidates: [],
      unavailableReason: attached.length
        ? "Attached pull requests can only be reviewed in a local execution workspace."
        : undefined,
    };
  }
  const { thread } = params;
  if (!thread || !reviewWorkspacePathMatches(params.cwd, findPrimaryReviewWorkspaceCwd(thread))) {
    return { candidates: attached };
  }
  const workingState = thread.gitWorkingState;
  const checkout = {
    currentBranch: thread.observedGitBranch ?? thread.gitBranch,
    directoryGitStatus: params.directory?.gitStatus,
    gitWorkingState: workingState,
  };
  const checkedOut = findCheckedOutPullRequest({ ...checkout, prs: attached });
  // A clean checkout can default to the sole open PR when the comparison is
  // inconclusive. A known difference keeps the checkout as the default.
  const clean = workingState?.dirtyFiles === 0
    && workingState.untrackedFiles === 0
    && workingState.unpushedCommits === 0;
  const soleOpen = !checkedOut && clean ? soleOpenReviewPullRequest(attached) : undefined;
  const sync = soleOpen ? describeAttachedPullRequestLocalSync({ ...checkout, pr: soleOpen }) : undefined;
  return {
    candidates: attached,
    checkedOut,
    defaultPullRequest: checkedOut ?? (sync?.known && !sync.matches ? undefined : soleOpen),
  };
}

/** "a, b and c" — a difference list reads as prose, not as a bullet run. */
function formatReviewDivergence(differences: string[]): string {
  if (differences.length <= 1) {
    return differences[0] ?? "";
  }
  return `${differences.slice(0, -1).join(", ")} and ${differences.at(-1)}`;
}

function createReviewConfig(params: {
  directory?: NavigationDirectorySummary;
  thread?: NavigationThreadSummary;
  reviewCommand?: {
    cwd?: string;
    runMode?: ReviewRunMode;
    afterReview?: ReviewAfterAction;
    continuation?: string;
    codeReviewLevel?: ClaudeCodeReviewLevel;
    reviewer?: ReviewerSettings;
    target: AppServerReviewTarget;
  };
}): ReviewConfigState {
  const workspaceOptions = buildReviewWorkspaceOptions(params.thread);
  const preferredWorkspaceCwd = findPreferredReviewWorkspaceCwd(params.thread);
  const config: ReviewConfigState = {
    branch: buildReviewBranchOptions(params)[0] ?? "main",
    branchSource: "auto",
    commit: "",
    customInstructions: "",
    // A review rebuilt from its command keeps the choices it was queued with.
    runMode: params.reviewCommand?.runMode ?? "codex-sub-agent",
    ...(params.reviewCommand?.runMode ? { runModeChosen: true } : {}),
    ...(params.reviewCommand?.reviewer ? { reviewer: params.reviewCommand.reviewer } : {}),
    ...(params.reviewCommand?.codeReviewLevel ? { codeReviewLevel: params.reviewCommand.codeReviewLevel } : {}),
    ...(params.reviewCommand?.afterReview
      ? { waitAfterReview: params.reviewCommand.afterReview === "wait" }
      : {}),
    ...(params.reviewCommand?.continuation ? { nextStep: params.reviewCommand.continuation } : {}),
    target: "baseBranch",
    workspaceCwd: params.reviewCommand?.cwd ?? (
      preferredWorkspaceCwd ??
      (workspaceOptions.length === 1 ? workspaceOptions[0]?.cwd : undefined)
    ),
  };
  const target = params.reviewCommand?.target;
  if (!target) {
    const defaultPullRequest = reviewPullRequestsFor({
      cwd: config.workspaceCwd,
      directory: params.directory,
      thread: params.thread,
    }).defaultPullRequest;
    return defaultPullRequest
      ? {
          ...config,
          pullRequestUrls: [defaultPullRequest.url],
          target: "pullRequest",
        }
      : config;
  }
  if (target.type === "pullRequest") {
    return { ...config, target: "pullRequest", pullRequestUrls: [target.url] };
  }
  if (target.type === "pullRequests") {
    return {
      ...config,
      pullRequestUrls: target.pullRequests.map((member) => member.url),
      pullRequestsTogether: true,
      target: "pullRequest",
    };
  }
  if (target.type === "branch") {
    return { ...config, codeReviewBranch: target.branch, target: "branch" };
  }
  if (target.type === "path") {
    return { ...config, codeReviewPath: target.path, target: "path" };
  }
  if (target.type === "uncommittedChanges") {
    return { ...config, target: "uncommittedChanges" };
  }
  if (target.type === "baseBranch") {
    return {
      ...config,
      branch: target.branch,
      branchSource: "user",
      target: "baseBranch",
    };
  }
  if (target.type === "commit") {
    return { ...config, commit: target.sha, target: "commit" };
  }
  return {
    ...config,
    customInstructions: target.instructions,
    target: "custom",
  };
}

function linkedDirectoryReviewCwd(
  directory: NavigationThreadSummary["linkedDirectories"][number],
): string | undefined {
  const cwd = (directory.worktreePath ?? directory.path).trim();
  return cwd || undefined;
}

function buildReviewWorkspaceOptions(
  thread?: NavigationThreadSummary,
): ReviewWorkspaceOption[] {
  const options: ReviewWorkspaceOption[] = [];
  const seen = new Set<string>();
  for (const directory of thread?.linkedDirectories ?? []) {
    const cwd = linkedDirectoryReviewCwd(directory);
    if (!cwd || seen.has(cwd)) {
      continue;
    }
    seen.add(cwd);
    const label = directory.label.trim() || cwd;
    options.push({
      cwd,
      key: `${directory.id}:${cwd}`,
      label,
      path: cwd,
    });
  }
  return options;
}

function normalizeReviewWorkspacePath(value?: string): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
}

function reviewWorkspacePathMatches(
  left?: string,
  right?: string,
): boolean {
  const normalizedLeft = normalizeReviewWorkspacePath(left);
  const normalizedRight = normalizeReviewWorkspacePath(right);
  return Boolean(
    normalizedLeft &&
      normalizedRight &&
      normalizedLeft === normalizedRight,
  );
}

function findReviewDirectoryForWorkspace(params: {
  directories?: NavigationDirectorySummary[];
  directory?: NavigationDirectorySummary;
  thread?: NavigationThreadSummary;
  workspaceCwd?: string;
}): NavigationDirectorySummary | undefined {
  const workspaceCwd = normalizeReviewWorkspacePath(params.workspaceCwd);
  if (!workspaceCwd) {
    return params.directory;
  }

  const directories = [
    params.directory,
    ...(params.directories ?? []),
  ].filter((directory): directory is NavigationDirectorySummary =>
    Boolean(directory)
  );
  const directMatch = directories.find((directory) =>
    reviewWorkspacePathMatches(directory.path, workspaceCwd) ||
      reviewWorkspacePathMatches(
        directory.key.startsWith("directory:")
          ? directory.key.slice("directory:".length)
          : directory.key,
        workspaceCwd,
      )
  );
  if (directMatch) {
    return directMatch;
  }

  const linkedDirectory = params.thread?.linkedDirectories.find((directory) =>
    reviewWorkspacePathMatches(directory.worktreePath, workspaceCwd) ||
      reviewWorkspacePathMatches(directory.path, workspaceCwd)
  );
  if (!linkedDirectory) {
    return undefined;
  }

  return directories.find((directory) =>
    reviewWorkspacePathMatches(directory.path, linkedDirectory.path) ||
      reviewWorkspacePathMatches(directory.path, linkedDirectory.worktreePath) ||
      reviewWorkspacePathMatches(
        directory.key.startsWith("directory:")
          ? directory.key.slice("directory:".length)
          : directory.key,
        linkedDirectory.path,
      )
  );
}

function buildConfiguredReviewCommand(
  config: ReviewConfigState | undefined
): {
  cwd?: string;
  displayText: string;
  runMode: ReviewRunMode;
  target: AppServerReviewTarget;
} | undefined {
  if (!config?.target) {
    return undefined;
  }
  const cwd = config.workspaceCwd?.trim() || undefined;

  if (config.target === "pullRequest" && config.pullRequestsTogether
    && (config.pullRequestUrls?.length ?? 0) > 1) {
    const pullRequests = config.pullRequestUrls!.map((url) => ({ url }));
    return {
      ...(cwd ? { cwd } : {}),
      runMode: config.runMode,
      target: { type: "pullRequests", pullRequests },
      displayText: `Review ${pullRequestSetLabel(pullRequests)}`,
    };
  }

  if (config.target === "branch" || config.target === "path") {
    const value = (config.target === "branch" ? config.codeReviewBranch : config.codeReviewPath)?.trim();
    return value
      ? {
          ...(cwd ? { cwd } : {}),
          runMode: config.runMode,
          target: config.target === "branch"
            ? { type: "branch", branch: value }
            : { type: "path", path: value },
          displayText: config.target === "branch" ? `Review branch ${value}` : `Review ${value}`,
        }
      : undefined;
  }

  if (config.target === "pullRequest") {
    // Several checked PRs are submitted one review at a time by
    // submitReviewConfig; this builds the first.
    const pullRequestUrl = config.pullRequestUrls?.[0];
    return pullRequestUrl ? {
      ...(cwd ? { cwd } : {}),
      runMode: config.runMode,
      target: { type: "pullRequest", url: pullRequestUrl },
      displayText: `Review ${pullRequestUrl}`,
    } : undefined;
  }

  if (config.target === "uncommittedChanges") {
    return {
      ...(cwd ? { cwd } : {}),
      runMode: config.runMode,
      target: { type: "uncommittedChanges" },
      displayText: "Review current changes",
    };
  }

  if (config.target === "baseBranch") {
    const branch = config.branch.trim();
    return branch
      ? {
          ...(cwd ? { cwd } : {}),
          runMode: config.runMode,
          target: { type: "baseBranch", branch },
          displayText: `Review changes against ${branch}`,
        }
      : undefined;
  }

  if (config.target === "commit") {
    const sha = config.commit.trim();
    return sha
      ? {
          ...(cwd ? { cwd } : {}),
          runMode: config.runMode,
          target: { type: "commit", sha, title: null },
          displayText: `Review commit ${sha}`,
        }
      : undefined;
  }

  const instructions = config.customInstructions.trim();
  return instructions
    ? {
        ...(cwd ? { cwd } : {}),
        runMode: config.runMode,
        target: { type: "custom", instructions },
        displayText: "Review custom instructions",
      }
    : undefined;
}

function formatDraftPreview(draft: QueuedTurnDraft): string {
  if (draft.reviewCommand) {
    const { displayText, continuation } = draft.reviewCommand;
    return continuation ? `${displayText}, then: ${continuation}` : displayText;
  }

  const text = draft.text.trim();
  const questionReplies = parseCodexAsyncQuestionReply(text);
  if (questionReplies) {
    return summarizeCodexAsyncQuestionReply(questionReplies);
  }
  if (text) {
    return text;
  }

  if (draft.imageAttachments.length === 0 && draft.fileAttachments.length > 0) {
    return `${draft.fileAttachments.length} file${
      draft.fileAttachments.length === 1 ? "" : "s"
    }`;
  }

  return `${draft.imageAttachments.length} image${
    draft.imageAttachments.length === 1 ? "" : "s"
  }`;
}

/**
 * A queued message's images as thumbnail buttons: the first three, then a +N
 * for the rest. Each opens the window's image lightbox on that image, paging
 * through all of them. The lightbox gets its own copy of the list, so the
 * message can be sent while it is open.
 */
function QueuedImageAttachments(props: {
  attachments: ComposerImageAttachment[];
  /** 30px thumbnails, for the pending steer card. Otherwise 22px, for a row
   *  that must stay one line tall. */
  large?: boolean;
  /** Focus target on close, once the row that opened the lightbox is gone. */
  onFallbackFocus?: () => void;
}): ReactNode {
  if (props.attachments.length === 0) {
    return null;
  }

  const total = props.attachments.length;
  const visibleAttachments = props.attachments.slice(0, 3);
  const overflowCount = total - visibleAttachments.length;
  const open = (index: number) => openImageGallery({
    items: props.attachments.map((attachment, attachmentIndex) => ({
      alt: formatPastedImageAlt(attachment, attachmentIndex),
      dialogLabel: "Queued image",
      src: attachment.url,
    })),
    index,
    ...(props.onFallbackFocus ? { onFallbackFocus: props.onFallbackFocus } : {}),
  });
  const openLabel = (index: number) => `Open image ${index + 1} of ${total}`;

  return (
    <span
      className={[
        "composer__queued-thumbs",
        props.large ? "composer__queued-thumbs--large" : "",
      ].filter(Boolean).join(" ")}
      aria-label={`Queued image attachments: ${total}`}
      role="group"
    >
      {visibleAttachments.map((attachment, index) => (
        <button
          aria-label={openLabel(index)}
          className="composer__queued-thumb tooltip-target"
          data-tooltip={openLabel(index)}
          key={attachment.id}
          type="button"
          onClick={() => open(index)}
        >
          <img src={transcriptImagePreviewUrl(attachment.url)} alt="" />
        </button>
      ))}
      {overflowCount > 0 ? (
        <button
          aria-label={openLabel(3)}
          className="composer__queued-thumb composer__queued-thumb--count tooltip-target"
          data-tooltip={openLabel(3)}
          type="button"
          onClick={() => open(3)}
        >
          +{overflowCount}
        </button>
      ) : null}
    </span>
  );
}

const ENV_ACTION_RUN_CONFIRMATION_MS = 5_000;

type ThreadEnvActionStartingKey = {
  actionId: string;
  backend: NavigationThreadSummary["source"];
  threadId: string;
};

function sameThreadEnvActionStartingKey(
  left: ThreadEnvActionStartingKey | undefined,
  right: ThreadEnvActionStartingKey | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    left.backend === right.backend &&
    left.threadId === right.threadId &&
    left.actionId === right.actionId
  );
}

export { formatDurationMs, formatRunningDurationMs };

/**
 * Set of run identities the user has explicitly dismissed in this session.
 * Module-level so it survives Composer remounts (thread switches), but
 * cleared on page reload — fresh runs always show, since each run gets a
 * new runId on the server.
 */
const dismissedEnvActionAnchorKeys = new Set<string>();

/**
 * Approximate moment the renderer started this session. Runs whose latest
 * activity timestamp predates this are treated as historical (persisted
 * from a prior app launch) and not surfaced — otherwise the user would
 * have to re-dismiss the same finished run on every restart. The
 * persisted fields stay on the runtime so logs and a future "show last
 * run" affordance can still inspect them.
 */
const envActionAnchorSessionStartedAt = Date.now();

// Exported solely so the list filter + dismiss machinery can be unit-
// tested without standing up the full Composer; consumers should still
// reach the anchor through the Composer.
export function EnvActionAnchorList(props: {
  runtime?: Pick<CodexThreadEnvironmentRuntime, "actionRuns" | "environmentName"> | undefined;
  hiddenRunIds?: ReadonlySet<string>;
  onDismissRun?: (run: CodexEnvironmentActionRun) => void;
  onMoveToSidebar?: () => void;
  onStopRun?: (run: CodexEnvironmentActionRun, mode: "stop" | "terminate") => void;
}): ReactNode {
  // Superseded first, then dismissed: dismissing the newest result must not
  // bring back the one it replaced.
  const runs = withoutSupersededCodexEnvironmentActionRuns(
    readCodexEnvironmentActionRuns(props.runtime),
  );
  const visible = runs.filter((run) => {
    if (props.hiddenRunIds?.has(run.runId)) return false;
    if (dismissedEnvActionAnchorKeys.has(run.runId)) return false;
    const latestActivityAt = Math.max(run.exitedAt ?? 0, run.startedAt ?? 0);
    // Anything not started during this renderer session is treated as
    // historical / zombie and hidden. Note: the `< envActionAnchorSessionStartedAt`
    // check catches runs with timestamps that predate this session AND
    // runs with missing/zero timestamps (legacy overlay rows from before
    // actionStartedAt existed synthesise startedAt=0 via
    // readCodexEnvironmentActionRuns). The earlier `latestActivityAt > 0`
    // guard let those legacy entries slip through, leaving the user with
    // an undismissable "running" zombie after an app crash — see the
    // PwrAgent termination repro in PR #505 review.
    if (latestActivityAt < envActionAnchorSessionStartedAt) {
      return false;
    }
    return true;
  });
  // Bumped after dismissal to force a re-render (the dismissed-set lives
  // outside React state).
  const [, setDismissTick] = useState(0);

  if (visible.length === 0) return null;

  return (
    <EnvActionRunsView
      environmentName={props.runtime?.environmentName}
      onDismiss={(run) => {
        dismissedEnvActionAnchorKeys.add(run.runId);
        props.onDismissRun?.(run);
        setDismissTick((tick) => tick + 1);
      }}
      onMoveToSidebar={props.onMoveToSidebar}
      onStop={props.onStopRun}
      placement="composer"
      runs={visible}
    />
  );
}

// Exported solely so the entry can be unit-tested without standing up the
// full Composer; consumers should still go through EnvActionAnchorList.
export function EnvActionAnchorEntry(props: {
  run: CodexEnvironmentActionRun;
  environmentName: string | undefined;
  onDismiss: () => void;
  onStop?: (run: CodexEnvironmentActionRun, mode: "stop" | "terminate") => void;
}): ReactNode {
  return (
    <EnvActionRunEntry
      environmentName={props.environmentName}
      onDismiss={() => props.onDismiss()}
      onStop={props.onStop}
      placement="composer"
      run={props.run}
    />
  );
}

function parseStaleInterruptError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes("no active turn to interrupt");
}

function reviewSubmissionKey(command: {
  cwd?: string;
  target: AppServerReviewTarget;
}): string {
  const cwdPart = command.cwd ? `:${command.cwd}` : "";
  const target = command.target;
  switch (target.type) {
    case "baseBranch":
      return `review:baseBranch${cwdPart}:${target.branch}`;
    case "commit":
      return `review:commit${cwdPart}:${target.sha}:${target.title ?? ""}`;
    case "custom":
      return `review:custom${cwdPart}:${target.instructions}`;
    default:
      return `review${cwdPart}:${JSON.stringify(target)}`;
  }
}

/**
 * `matchAnywhere` is for populations the picker matches by substring —
 * thread titles, where the query rarely starts the name. Prefix-ranked
 * populations ($ skills, / commands, @ directories) keep the leading-run
 * highlight so the emphasis always sits on what was typed.
 */
/**
 * Paths carried by an explicit Composer reference. We intentionally do not
 * scan arbitrary text for filesystem-looking values: a tray attachment or an
 * `@` reference token is the user action that authorizes local inspection.
 */
function listExplicitComposerReferencePaths(
  fileRefs: ComposerFileAttachment[],
  skillTokens: ComposerSkillToken[],
): string[] {
  const paths = new Set<string>();
  const add = (rawPath: string | undefined): void => {
    const filePath = rawPath?.trim();
    if (
      filePath
      && (
        filePath.startsWith("/")
        || filePath.startsWith("\\\\")
        || /^[A-Za-z]:[\\/]/u.test(filePath)
      )
    ) {
      paths.add(filePath);
    }
  };

  for (const fileRef of fileRefs) {
    add(fileRef.path);
  }
  for (const token of skillTokens) {
    if (token.kind === "file" || token.kind === "directory") {
      add(token.path);
    }
  }
  return [...paths].sort();
}

function listComposerPdfReferences(params: {
  fileAttachments: ComposerFileAttachment[];
  pdfPaths: string[];
  skillTokens: ComposerSkillToken[];
}): ComposerPdfReference[] {
  const attachmentByPath = new Map(
    params.fileAttachments.map((attachment) => [attachment.path, attachment]),
  );
  const labelByPath = new Map<string, string>();
  for (const token of params.skillTokens) {
    if (
      (token.kind === "file" || token.kind === "directory")
      && token.path
      && !labelByPath.has(token.path)
    ) {
      labelByPath.set(token.path, token.name);
    }
  }

  return params.pdfPaths.map((path) => {
    const attachment = attachmentByPath.get(path);
    return {
      ...(attachment ? { attachmentId: attachment.id } : {}),
      label: attachment?.label ?? labelByPath.get(path) ?? fileLabelFromPath(path),
      path,
    };
  });
}

/**
 * Keep the normal markdown reference visible in the transcript, while also
 * preserving the explicit user selection for main-process document handling.
 * File-tray entries and file chips are known local files; a hydrated generic
 * `@` chip joins them only after the bounded main-process inspection confirms
 * it is a regular file.
 */
function buildLocalFileInputs(
  fileRefs: ComposerFileAttachment[],
  skillTokens: ComposerSkillToken[],
  inspectedFilePaths: Iterable<string> = [],
): Extract<AppServerTurnInputItem, { type: "localFile" }>[] {
  const inputsByPath = new Map<
    string,
    Extract<AppServerTurnInputItem, { type: "localFile" }>
  >();
  const inspectedPaths = new Set(inspectedFilePaths);
  const add = (name: string | undefined, rawPath: string | undefined): void => {
    const filePath = rawPath?.trim();
    if (!filePath || inputsByPath.has(filePath)) {
      return;
    }
    const label = name?.trim();
    inputsByPath.set(filePath, {
      type: "localFile",
      ...(label ? { name: label } : {}),
      path: filePath,
    });
  };

  for (const fileRef of fileRefs) {
    if (!fileRef.originalInput) add(fileRef.label, fileRef.path);
  }
  for (const token of skillTokens) {
    if (
      token.kind === "file"
      || (token.kind === "directory" && inspectedPaths.has(token.path ?? ""))
    ) {
      add(token.name, token.path);
    }
  }
  return [...inputsByPath.values()];
}

function mergeDerivedLocalFileInputs(
  existingInput: AppServerTurnInputItem[] | undefined,
  derivedInput: AppServerTurnInputItem[],
): AppServerTurnInputItem[] {
  if (!existingInput?.length) {
    return derivedInput;
  }

  const localFilePaths = new Set<string>();
  const merged = existingInput.filter((item) => {
    if (item.type !== "localFile") {
      return true;
    }
    if (localFilePaths.has(item.path)) {
      return false;
    }
    localFilePaths.add(item.path);
    return true;
  });
  for (const item of derivedInput) {
    if (item.type === "localFile" && !localFilePaths.has(item.path)) {
      localFilePaths.add(item.path);
      merged.push(item);
    }
  }
  return merged;
}

const MCP_ACCESS_TOOLTIP =
  "Choose PwrAgent gateway connections for this thread. "
  + "They are added to the agent's own MCP servers.";
const CODEX_MCP_CONFIG_TOOLTIP =
  "List the MCP servers Codex loads from its own config.";
const CLAUDE_MCP_CONFIG_TOOLTIP =
  "List the MCP servers Claude Code loads from its own settings, "
  + ".mcp.json and plugins.";
const MONITOR_JOB_SUGGESTIONS_TOOLTIP =
  "Suggest a monitor job once per turn when repeated polling is detected.";

function ComposerThreadOptionsMenu(props: {
  agentThread: boolean;
  disabled?: boolean;
  settingsSaving?: boolean;
  existingCodexThread?: boolean;
  /**
   * Managed connections this thread has selected. Undefined hides the badge;
   * zero is worth showing only inside the menu, where the label states it.
   */
  mcpConnectionCount?: number;
  onAgentThreadChange?: (agentThread: boolean) => void;
  onAgentPresets?: () => void;
  /** The draft as canonical Markdown, offered to Save draft as prompt. */
  draftText?: string;
  onShowMcpInventory?: () => void;
  /** Whose own MCP config the inventory row opens. */
  mcpInventoryAgent?: "codex" | "claude";
  onShowMcpAccess?: () => void;
  jobMonitorCreation?: boolean;
  onJobMonitorCreationChange?: (enabled: boolean) => Promise<void>;
  activeTurnId?: string;
  runningMonitorCount?: number;
  runningMonitorCountIncomplete?: boolean;
  onShowRunningMonitors?: () => void;
  /**
   * Effective Token Miser state for this thread. Undefined hides the item.
   */
  monitorJobSuggestions?: boolean;
  monitorJobSuggestionsOverridden?: boolean;
  onMonitorJobSuggestionsChange?: (enabled: boolean | null) => void;
  tokenMiser?: boolean;
  tokenMiserOverridden?: boolean;
  onTokenMiserChange?: (enabled: boolean | null) => void;
  /**
   * The trigger, when the composer anchors a folded control's popover to it.
   */
  triggerRef?: RefObject<HTMLButtonElement | null>;
  /**
   * Items for the controls the row has folded into ⋮, drawn above the
   * thread options. `close` shuts the menu before an item acts.
   */
  renderFoldedItems?: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const savePrompt = useContext(TranscriptSavePromptContext);
  const [requestedJobMonitorCreation, setRequestedJobMonitorCreation] = useState<boolean>();
  const [failedJobMonitorCreation, setFailedJobMonitorCreation] = useState<boolean>();
  const [jobMonitorEnabledDuringTurn, setJobMonitorEnabledDuringTurn] = useState<string>();
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const ownTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = props.triggerRef ?? ownTriggerRef;
  const pointerOpenedMenu = useRef(false);
  const foldedItems = open ? props.renderFoldedItems?.(() => setOpen(false)) : undefined;
  useMenuNavigation({ open, menuRef, triggerRef, onClose: () => setOpen(false), includeAriaDisabled: true });
  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (
        !menuRef.current?.contains(target)
        && !triggerRef.current?.contains(target)
        // A submenu is a portal outside the menu's element.
        && !isInsideComposerSubmenu(event.target, menuId)
      ) setOpen(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [menuId, open, triggerRef]);
  const getTooltipHorizontalBounds = useCallback((target: HTMLElement) => {
    const composerSetup = target.closest<HTMLElement>(".composer__setup");
    if (!composerSetup) {
      return undefined;
    }
    const { left, right } = composerSetup.getBoundingClientRect();
    return { left, right };
  }, []);
  const {
    tooltipId,
    show: showTooltip,
    hide: hideTooltip,
    visible: tooltipVisible,
    tooltipNode,
  } = useViewportTooltip({
    className: "viewport-tooltip",
    getHorizontalBounds: getTooltipHorizontalBounds,
  });
  // A row's tooltip sits beside the whole menu, level with the row. Above or
  // below the row it covered the neighbouring rows the pointer was heading for.
  const getMenuTooltipAnchorRect = useCallback((target: HTMLElement) => {
    const menu = target.closest<HTMLElement>(".composer-thread-options__menu") ?? target;
    return menu.getBoundingClientRect();
  }, []);
  const {
    tooltipId: menuTooltipId,
    show: showMenuTooltip,
    showAfterDelay: showMenuTooltipAfterDelay,
    hide: hideMenuTooltip,
    visible: menuTooltipVisible,
    tooltipNode: menuTooltipNode,
  } = useViewportTooltip({
    className: "viewport-tooltip",
    placement: "beside",
    getAnchorRect: getMenuTooltipAnchorRect,
    getHorizontalBounds: getTooltipHorizontalBounds,
  });
  // A row that keyboard focus reaches below or above the menu's scrolled
  // view is scrolled into it after the focus event, and a tooltip shown from
  // that event read the scroll as its anchor leaving and hid. Showing on the
  // next frame lets that scroll land first: scroll events are dispatched
  // before animation frame callbacks, and the row is measured where it ended.
  const focusTooltipFrame = useRef<number | null>(null);
  const cancelFocusTooltip = useCallback(() => {
    if (focusTooltipFrame.current !== null) {
      window.cancelAnimationFrame(focusTooltipFrame.current);
      focusTooltipFrame.current = null;
    }
  }, []);
  useEffect(() => cancelFocusTooltip, [cancelFocusTooltip]);
  const showMenuTooltipOnFocus = useCallback((target: HTMLElement, content: ReactNode) => {
    cancelFocusTooltip();
    focusTooltipFrame.current = window.requestAnimationFrame(() => {
      focusTooltipFrame.current = null;
      if (target.isConnected && target.contains(document.activeElement)) {
        showMenuTooltip(target, content);
      }
    });
  }, [cancelFocusTooltip, showMenuTooltip]);
  const agentThreadChangeDisabled =
    props.disabled || props.settingsSaving ||
    !props.onAgentThreadChange;
  const agentThreadTooltip = props.existingCodexThread
    ? `${AGENT_THREAD_CAPABILITIES} ${CODEX_AGENT_THREAD_CHANGE_NOTE}`
    : AGENT_THREAD_CAPABILITIES;
  const mcpInventoryTooltip = props.mcpInventoryAgent === "claude"
    ? CLAUDE_MCP_CONFIG_TOOLTIP
    : CODEX_MCP_CONFIG_TOOLTIP;
  const tokenMiserTooltip =
    "Summarize large tool results with a helper model before they "
    + "enter this thread's context. Saves context and replay cost; "
    + "each gated result adds a helper round trip to the turn."
    + (props.tokenMiserOverridden
      ? " This thread overrides the global setting."
      : "");

  // The menu usually opens left from the final settings control. When that
  // control wraps onto a new row, though, opening left would put the panel
  // underneath the thread sidebar. Keep it inside the settings row instead.
  const menuStyle = useComposerPopoverClamp(open, menuRef);

  const monitorCreationOff = props.jobMonitorCreation === false;
  const jobMonitorSaving = requestedJobMonitorCreation !== undefined;
  const switchesDisabled = props.disabled || props.settingsSaving || jobMonitorSaving;
  const monitorSuggestionsDisabled = monitorCreationOff || switchesDisabled;
  const runningMonitors = props.runningMonitorCount ?? 0;
  const showRunningCount = !monitorCreationOff && runningMonitors > 0 && !props.runningMonitorCountIncomplete;
  let monitorDescription: string | undefined;
  if (failedJobMonitorCreation !== undefined && failedJobMonitorCreation === monitorCreationOff) {
    monitorDescription = failedJobMonitorCreation ? "Couldn't turn on. Still off." : "Couldn't turn off. Still on.";
  } else if (monitorCreationOff) {
    monitorDescription = "The agent can't start new ones.";
    if (runningMonitors > 0) {
      monitorDescription += props.runningMonitorCountIncomplete
        ? " Running monitors still report back."
        : runningMonitors === 1 ? " 1 running still reports back." : ` ${runningMonitors} running still report back.`;
    }
  } else if (props.activeTurnId && jobMonitorEnabledDuringTurn === props.activeTurnId) {
    monitorDescription = "Available from the agent's next turn.";
  }
  const jobMonitorTooltip = "Let the agent start Job Monitors: helper threads that poll until something changes, then wake this thread. Off stops new ones; running monitors still report back.";
  const jobMonitorDescriptionIds = [
    `${menuId}-monitor-help`,
    ...(showRunningCount ? [`${menuId}-monitor-count`] : []),
    ...(monitorDescription ? [`${menuId}-monitor-description`] : []),
  ].join(" ");
  const changeJobMonitorCreation = async () => {
    if (switchesDisabled || !props.onJobMonitorCreationChange) return;
    setRequestedJobMonitorCreation(monitorCreationOff);
    setFailedJobMonitorCreation(undefined);
    try {
      await props.onJobMonitorCreationChange(monitorCreationOff);
      setJobMonitorEnabledDuringTurn(monitorCreationOff ? props.activeTurnId : undefined);
    } catch {
      setFailedJobMonitorCreation(monitorCreationOff);
    } finally {
      setRequestedJobMonitorCreation(undefined);
    }
  };
  const threadOptionsAriaLabel = props.mcpConnectionCount
    ? `Thread options, ${props.mcpConnectionCount} PwrAgent ${
        props.mcpConnectionCount === 1 ? "connection" : "connections"
      }`
    : "Thread options";
  const threadOptionsTooltip = (props.mcpConnectionCount
    ? `Thread options — ${props.mcpConnectionCount} PwrAgent ${
        props.mcpConnectionCount === 1 ? "connection" : "connections"
      }`
    : "Thread options") + (monitorCreationOff ? props.mcpConnectionCount ? " · Job Monitors off" : " — Job Monitors off" : "");

  return (
    <div className="composer-thread-options">
      <button
        ref={triggerRef}
        aria-controls={open ? menuId : undefined}
        aria-describedby={tooltipVisible ? tooltipId : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={threadOptionsAriaLabel}
        className={`composer__toggle${
          props.agentThread ? " is-active" : ""
        }`}
        disabled={props.disabled}
        type="button"
        onBlur={hideTooltip}
        onClick={(event) => {
          pointerOpenedMenu.current = !open && event.detail > 0;
          hideTooltip();
          setOpen((current) => !current);
        }}
        onFocus={(event) => {
          if (!open) {
            showTooltip(event.currentTarget, threadOptionsTooltip);
          }
        }}
        onMouseEnter={(event) => {
          if (!open) {
            showTooltip(event.currentTarget, threadOptionsTooltip);
          }
        }}
        onMouseLeave={hideTooltip}
      >
        <MoreVerticalIcon size={15} aria-hidden="true" />
        {props.mcpConnectionCount ? (
          <span aria-hidden="true" className="composer__toggle-count">
            {props.mcpConnectionCount}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          aria-label="Thread options"
          className={`composer-dropdown__menu composer-dropdown__menu--dense composer-thread-options__menu${
            props.onJobMonitorCreationChange ? " composer-thread-options__menu--job-monitors" : ""
          }`}
          id={menuId}
          ref={menuRef}
          role="menu"
          tabIndex={-1}
          style={menuStyle}
        >
          <div
            className="composer-thread-options__item"
            onBlur={hideMenuTooltip}
            onFocus={(event) => {
              if (pointerOpenedMenu.current) {
                pointerOpenedMenu.current = false;
                return;
              }
              showMenuTooltipOnFocus(event.currentTarget, agentThreadTooltip);
            }}
            onMouseEnter={(event) => {
              showMenuTooltipAfterDelay(event.currentTarget, agentThreadTooltip);
            }}
            onMouseLeave={hideMenuTooltip}
          >
            <button
              aria-checked={props.agentThread}
              aria-describedby={menuTooltipVisible ? menuTooltipId : undefined}
              className="composer-dropdown__option composer-thread-options__option"
              aria-disabled={agentThreadChangeDisabled || undefined}
              role="menuitemcheckbox"
              type="button"
              onClick={() => {
                if (!agentThreadChangeDisabled) props.onAgentThreadChange?.(!props.agentThread);
              }}
            >
              <span className="composer-thread-options__label">Agent thread</span>
              <span
                aria-hidden="true"
                className={`composer-thread-options__toggle${
                  props.agentThread ? " is-checked" : ""
                }`}
              >
                <span className="composer-thread-options__toggle-thumb" />
              </span>
            </button>
          </div>
          {props.onAgentPresets ? (
            <button className="composer-dropdown__option" disabled={props.disabled} role="menuitem" type="button"
              onClick={() => { hideMenuTooltip(); setOpen(false); props.onAgentPresets?.(); }}>
              Start from preset…
            </button>
          ) : null}
          {savePrompt && props.draftText?.trim() ? (
            <button className="composer-dropdown__option" role="menuitem" type="button"
              onClick={() => { hideMenuTooltip(); setOpen(false); savePrompt(props.draftText!); }}>
              Save draft as prompt…
            </button>
          ) : null}
          {props.onJobMonitorCreationChange ? (
            <>
              <button
                aria-label="Job Monitors"
                aria-checked={requestedJobMonitorCreation ?? !monitorCreationOff}
                aria-busy={jobMonitorSaving || undefined}
                aria-disabled={switchesDisabled || undefined}
                aria-describedby={jobMonitorDescriptionIds}
                className="composer-dropdown__option composer-thread-options__option"
                role="menuitemcheckbox"
                type="button"
                onClick={() => { hideMenuTooltip(); void changeJobMonitorCreation(); }}
                onFocus={(event) => showMenuTooltipOnFocus(event.currentTarget, jobMonitorTooltip)}
                onBlur={hideMenuTooltip}
                onMouseEnter={(event) => showMenuTooltipAfterDelay(event.currentTarget, jobMonitorTooltip)}
                onMouseLeave={hideMenuTooltip}
              >
                <span className="composer-thread-options__label">
                  Job Monitors
                  {showRunningCount ? (
                    <span className="composer-dropdown__option-description composer-thread-options__note"> <span aria-hidden="true">· </span><span id={`${menuId}-monitor-count`}>{runningMonitors} running</span></span>
                  ) : null}
                  {monitorDescription ? (
                    <span className="composer-dropdown__option-description composer-thread-options__note composer-thread-options__detail" id={`${menuId}-monitor-description`}>
                      {monitorDescription}
                    </span>
                  ) : null}
                </span>
                <span aria-hidden="true" className={`composer-thread-options__toggle${(requestedJobMonitorCreation ?? !monitorCreationOff) ? " is-checked" : ""}${jobMonitorSaving ? " is-saving" : ""}`}>
                  <span className="composer-thread-options__toggle-thumb" />
                </span>
              </button>
              <span hidden id={`${menuId}-monitor-help`}>{jobMonitorTooltip}</span>
              {monitorCreationOff && props.onShowRunningMonitors && runningMonitors > 0 ? (
                <button
                  className="composer-dropdown__option"
                  role="menuitem"
                  type="button"
                  onClick={() => { setOpen(false); props.onShowRunningMonitors?.(); }}
                >
                  Show running monitors…
                </button>
              ) : null}
            </>
          ) : null}
          {props.onMonitorJobSuggestionsChange ? (
            <>
              <button
                aria-label="Monitor job suggestions"
                aria-checked={!monitorCreationOff && (props.monitorJobSuggestions ?? true)}
                aria-disabled={monitorSuggestionsDisabled || undefined}
                aria-describedby={[
                  ...(monitorCreationOff ? [`${menuId}-monitor-suggestions-description`] : []),
                  ...(menuTooltipVisible ? [menuTooltipId] : []),
                ].join(" ") || undefined}
                className="composer-dropdown__option composer-thread-options__option"
                role="menuitemcheckbox"
                type="button"
                onFocus={(event) => showMenuTooltipOnFocus(event.currentTarget, MONITOR_JOB_SUGGESTIONS_TOOLTIP)}
                onBlur={hideMenuTooltip}
                onMouseEnter={(event) => showMenuTooltipAfterDelay(event.currentTarget, MONITOR_JOB_SUGGESTIONS_TOOLTIP)}
                onMouseLeave={hideMenuTooltip}
                onClick={() => {
                  if (!monitorSuggestionsDisabled) props.onMonitorJobSuggestionsChange?.(!(props.monitorJobSuggestions ?? true));
                }}
              >
                <span className="composer-thread-options__label">
                  Monitor job suggestions
                  {monitorCreationOff ? <span className="composer-thread-options__note composer-thread-options__note--dependency" id={`${menuId}-monitor-suggestions-description`}> · needs Job Monitors</span> : null}
                </span>
                <span aria-hidden="true" className={`composer-thread-options__toggle${
                  !monitorCreationOff && (props.monitorJobSuggestions ?? true) ? " is-checked" : ""
                }`}>
                  <span className="composer-thread-options__toggle-thumb" />
                </span>
              </button>
              {props.monitorJobSuggestionsOverridden && !monitorCreationOff ? (
                <button
                  className="composer-dropdown__option"
                  aria-disabled={switchesDisabled || undefined}
                  role="menuitem"
                  type="button"
                  onClick={() => { if (!switchesDisabled) props.onMonitorJobSuggestionsChange?.(null); }}
                >
                  Use default for monitor suggestions
                </button>
              ) : null}
            </>
          ) : null}
          {props.tokenMiser !== undefined && props.onTokenMiserChange ? (
            <>
              <div
                className="composer-thread-options__item"
                onBlur={hideMenuTooltip}
                onFocus={(event) => {
                  showMenuTooltipOnFocus(event.currentTarget, tokenMiserTooltip);
                }}
                onMouseEnter={(event) => {
                  showMenuTooltipAfterDelay(
                    event.currentTarget,
                    tokenMiserTooltip,
                  );
                }}
                onMouseLeave={hideMenuTooltip}
              >
                <button
                  aria-checked={props.tokenMiser}
                  aria-describedby={
                    menuTooltipVisible ? menuTooltipId : undefined
                  }
                  className="composer-dropdown__option composer-thread-options__option"
                  aria-disabled={switchesDisabled || undefined}
                  role="menuitemcheckbox"
                  type="button"
                  onClick={() => {
                    if (!switchesDisabled) props.onTokenMiserChange?.(!props.tokenMiser);
                  }}
                >
                  <span className="composer-thread-options__label">
                    Token Miser
                    {props.tokenMiserOverridden ? (
                      <span className="composer-thread-options__note"> · this thread</span>
                    ) : null}
                  </span>
                  <span
                    aria-hidden="true"
                    className={`composer-thread-options__toggle${
                      props.tokenMiser ? " is-checked" : ""
                    }`}
                  >
                    <span className="composer-thread-options__toggle-thumb" />
                  </span>
                </button>
              </div>
              {props.tokenMiserOverridden ? (
                <button
                  className="composer-dropdown__option composer-thread-options__option"
                  aria-disabled={switchesDisabled || undefined}
                  role="menuitem"
                  type="button"
                  onClick={() => {
                    if (!switchesDisabled) props.onTokenMiserChange?.(null);
                  }}
                >
                  <span className="composer-thread-options__label">
                    Use global Token Miser setting
                  </span>
                </button>
              ) : null}
            </>
          ) : null}
          {/* Two kinds of MCP servers reach a thread: PwrAgent gateway
              connections and the agent's own config. Each row names its
              owner so the two cannot be mistaken for each other. */}
          {props.onShowMcpAccess || props.onShowMcpInventory ? (
            <div className="composer-dropdown__separator" role="separator" />
          ) : null}
          {props.onShowMcpAccess ? (
            <button
              className="composer-dropdown__option composer-thread-options__option"
              aria-describedby={menuTooltipVisible ? menuTooltipId : undefined}
              role="menuitem"
              type="button"
              onClick={() => {
                hideMenuTooltip();
                setOpen(false);
                props.onShowMcpAccess?.();
              }}
              onFocus={(event) => showMenuTooltipOnFocus(event.currentTarget, MCP_ACCESS_TOOLTIP)}
              onBlur={hideMenuTooltip}
              onMouseEnter={(event) => {
                showMenuTooltipAfterDelay(event.currentTarget, MCP_ACCESS_TOOLTIP);
              }}
              onMouseLeave={hideMenuTooltip}
            >
              <span className="composer-thread-options__label">
                PwrAgent MCPs&hellip;
                <span className="composer-thread-options__note">
                  {props.mcpConnectionCount === undefined
                    ? ""
                    : props.mcpConnectionCount === 0
                      ? " · none selected"
                      : ` · ${props.mcpConnectionCount} selected`}
                </span>
              </span>
            </button>
          ) : null}
          {props.onShowMcpInventory ? (
            <button
              className="composer-dropdown__option composer-thread-options__option"
              role="menuitem"
              type="button"
              aria-describedby={menuTooltipVisible ? menuTooltipId : undefined}
              onClick={() => {
                hideMenuTooltip();
                setOpen(false);
                props.onShowMcpInventory?.();
              }}
              onFocus={(event) => showMenuTooltipOnFocus(event.currentTarget, mcpInventoryTooltip)}
              onBlur={hideMenuTooltip}
              onMouseEnter={(event) => {
                showMenuTooltipAfterDelay(event.currentTarget, mcpInventoryTooltip);
              }}
              onMouseLeave={hideMenuTooltip}
            >
              <span className="composer-thread-options__label">
                {props.mcpInventoryAgent === "claude" ? "Claude" : "Codex"}
                {" MCPs"}&hellip;
              </span>
            </button>
          ) : null}
          {/* The menu opens above ⋮. Its own switches stay at the top, out of
              the way, and the controls folded out of the row sit nearest the
              trigger, the ones used most last. */}
          {foldedItems ? (
            <>
              <div className="composer-dropdown__separator" role="separator" />
              <ComposerMenuOwnerContext.Provider value={menuId}>
                {foldedItems}
              </ComposerMenuOwnerContext.Provider>
            </>
          ) : null}
        </div>
      ) : null}
      {tooltipNode}
      {menuTooltipNode}
    </div>
  );
}

/**
 * Places a portalled review branch/commit menu directly above its input in
 * viewport coordinates so `.composer__review-body`'s `overflow-y: auto` never
 * clips the menu while the panel shrinks in tight panes.
 */
function useReviewPickerPortalPlacement(params: {
  open: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  maxWidth: number;
  maxHeight: number;
}): { left: number; bottom: number; width: number; maxHeight: number } | undefined {
  const { open, anchorRef, maxWidth, maxHeight } = params;
  const [placement, setPlacement] = useState<{
    left: number;
    bottom: number;
    width: number;
    maxHeight: number;
  }>();
  const place = useCallback(() => {
    const rect = anchorRef.current?.getBoundingClientRect();
    if (!rect) return;
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;
    const width = Math.max(120, Math.min(maxWidth, viewportW - 32));
    const left = Math.max(16, Math.min(rect.left, viewportW - width - 16));
    const roomAbove = Math.floor(rect.top - portalViewportTop() - 16);
    const bottom = Math.max(16, Math.round(viewportH - rect.top + 8));
    const cappedHeight = Math.max(140, Math.min(maxHeight, roomAbove));
    setPlacement((current) =>
      current
      && current.left === left
      && current.bottom === bottom
      && current.width === width
      && current.maxHeight === cappedHeight
        ? current
        : { left, bottom, width, maxHeight: cappedHeight },
    );
  }, [anchorRef, maxHeight, maxWidth]);

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(undefined);
      return;
    }
    place();
    const observer = typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(place);
    if (anchorRef.current) observer?.observe(anchorRef.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef, open, place]);

  return placement;
}

export function ReviewBranchPicker(props: {
  ariaLabel: string;
  onChange: (value: string) => void;
  options: LaunchpadBranchOption[];
  portal?: boolean;
  /** Portal host outside the scrollable body (defaults to `document.body`). */
  portalContainerRef?: RefObject<HTMLElement | null>;
  value: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [filterText, setFilterText] = useState("");
  const inputId = useId();
  const listboxId = useId();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const portal = props.portal === true;
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismissableMenu<HTMLDivElement>(open && !portal, close);
  const getPortaledSurface = useCallback(() => menuRef.current, []);
  useDismissableLayer({
    open: open && portal,
    onDismiss: close,
    surfaceRef: ref,
    triggerRef: ref,
    getPortaledSurface,
  });
  useCloseOnOutsidePointer({
    open: open && portal,
    triggerRef: ref,
    menuRef,
    onClose: close,
  });
  const portalPlacement = useReviewPickerPortalPlacement({
    open: open && portal,
    anchorRef: ref,
    maxWidth: 640,
    maxHeight: 420,
  });
  const nowMs = Date.now();
  const query = filterText.trim().toLowerCase();
  const visibleOptions = useMemo(() => {
    if (!query) {
      return props.options;
    }
    return props.options.filter((option) =>
      option.name.toLowerCase().includes(query),
    );
  }, [props.options, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [filterText]);

  useEffect(() => {
    setActiveIndex((current) =>
      visibleOptions.length === 0
        ? 0
        : Math.min(current, visibleOptions.length - 1),
    );
  }, [visibleOptions.length]);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const option = optionRefs.current[activeIndex];
    if (typeof option?.scrollIntoView === "function") {
      option.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex, open]);

  const commit = (name: string): void => {
    props.onChange(name);
    setFilterText("");
    setOpen(false);
  };

  const handleKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === "ArrowDown") {
      if (visibleOptions.length === 0) {
        return;
      }
      event.preventDefault();
      const wasOpen = open;
      setOpen(true);
      setActiveIndex((current) =>
        wasOpen ? Math.min(visibleOptions.length - 1, current + 1) : 0,
      );
      return;
    }
    if (event.key === "ArrowUp") {
      if (visibleOptions.length === 0) {
        return;
      }
      event.preventDefault();
      const wasOpen = open;
      setOpen(true);
      setActiveIndex((current) => Math.max(0, current - 1));
      if (!wasOpen) {
        setActiveIndex(visibleOptions.length - 1);
      }
      return;
    }
    if (event.key === "Enter" && open) {
      const option = visibleOptions[activeIndex];
      if (option) {
        event.preventDefault();
        commit(option.name);
      }
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  };

  const shouldShowMenu = open && props.options.length > 0;
  const activeOptionId = shouldShowMenu && visibleOptions.length > 0
    ? `${listboxId}-option-${activeIndex}`
    : undefined;

  const menuNode = shouldShowMenu ? (
    <div
      className={`branch-picker__menu review-branch-picker__menu${
        portal ? " review-branch-picker__menu--portal" : ""
      }`}
      ref={menuRef}
      style={portal ? portalPlacement : undefined}
    >
          <div className="branch-picker__search">
            <span aria-hidden="true" className="branch-picker__search-icon">
              <SearchIcon size={13} />
            </span>
            <input
              aria-label="Find a branch"
              className="branch-picker__search-input"
              placeholder="Find a branch"
              type="text"
              value={filterText}
              onChange={(event) => {
                setFilterText(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={handleKeyDown}
            />
          </div>
          <div
            aria-label={`${props.ariaLabel} options`}
            className="branch-picker__list"
            id={listboxId}
            role="listbox"
          >
            {visibleOptions.length === 0 ? (
              <p className="branch-picker__empty">No branches match your filter.</p>
            ) : (
              visibleOptions.map((option, index) => {
                const isSelected = option.name === props.value.trim();
                const relativeTime = formatBranchRelativeTime(
                  option.lastCommitAt,
                  nowMs,
                );
                return (
                  <button
                    aria-label={option.name}
                    aria-selected={isSelected}
                    className={[
                      "branch-picker__option",
                      index === activeIndex ? "is-active" : "",
                      isSelected ? "is-selected" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    id={`${listboxId}-option-${index}`}
                    key={option.name}
                    ref={(element) => {
                      optionRefs.current[index] = element;
                    }}
                    role="option"
                    tabIndex={-1}
                    type="button"
                    onClick={() => commit(option.name)}
                    onMouseEnter={() => setActiveIndex(index)}
                  >
                    <span aria-hidden="true" className="branch-picker__option-check">
                      {isSelected ? "✓" : ""}
                    </span>
                    <span aria-hidden="true" className="branch-picker__option-icon">
                      <BranchIcon size={12} />
                    </span>
                    <span className="branch-picker__option-name">{option.name}</span>
                    {option.current ? (
                      <span
                        aria-hidden="true"
                        className="branch-picker__badge branch-picker__badge--current"
                      >
                        Current
                      </span>
                    ) : null}
                    {option.isDefault ? (
                      <span
                        aria-hidden="true"
                        className="branch-picker__badge branch-picker__badge--default"
                      >
                        Default
                      </span>
                    ) : null}
                    {option.inUse ? (
                      <span
                        aria-hidden="true"
                        className="branch-picker__badge branch-picker__badge--in-use"
                      >
                        In use
                      </span>
                    ) : null}
                    {relativeTime ? (
                      <span aria-hidden="true" className="branch-picker__option-time">
                        {relativeTime}
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
  ) : null;

  return (
    <div className="review-branch-picker" ref={ref}>
      <input
        aria-activedescendant={activeOptionId}
        aria-autocomplete="list"
        aria-controls={shouldShowMenu ? listboxId : undefined}
        aria-expanded={shouldShowMenu}
        aria-haspopup="listbox"
        aria-label={props.ariaLabel}
        className="composer__review-input"
        id={inputId}
        role="combobox"
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
          setFilterText(event.target.value);
          setOpen(true);
        }}
        onClick={() => {
          setFilterText("");
          setOpen(props.options.length > 0);
        }}
        onFocus={() => {
          setFilterText("");
          setOpen(props.options.length > 0);
        }}
        onKeyDown={handleKeyDown}
      />
      {portal && menuNode
        ? createPortal(menuNode, props.portalContainerRef?.current ?? document.body)
        : menuNode}
    </div>
  );
}

function ReviewCommitPicker(props: {
  inputRef?: Ref<HTMLInputElement>;
  onChange: (value: string) => void;
  options: NavigationGitCommitSummary[];
  portal?: boolean;
  /** Portal host outside the scrollable body (defaults to `document.body`). */
  portalContainerRef?: RefObject<HTMLElement | null>;
  value: string;
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputId = useId();
  const listboxId = useId();
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const menuRef = useRef<HTMLDivElement>(null);
  const portal = props.portal === true;
  const close = useCallback(() => setOpen(false), []);
  const ref = useDismissableMenu<HTMLDivElement>(open && !portal, close);
  const getPortaledSurface = useCallback(() => menuRef.current, []);
  useDismissableLayer({
    open: open && portal,
    onDismiss: close,
    surfaceRef: ref,
    triggerRef: ref,
    getPortaledSurface,
  });
  useCloseOnOutsidePointer({
    open: open && portal,
    triggerRef: ref,
    menuRef,
    onClose: close,
  });
  const portalPlacement = useReviewPickerPortalPlacement({
    open: open && portal,
    anchorRef: ref,
    maxWidth: 640,
    maxHeight: 360,
  });
  const nowMs = Date.now();
  const query = props.value.trim().toLowerCase();
  const visibleOptions = useMemo(() => {
    if (!query) {
      return props.options.slice(0, 20);
    }
    return props.options
      .filter((option) => {
        const haystack = `${option.sha} ${option.shortSha} ${option.subject}`.toLowerCase();
        return haystack.includes(query);
      })
      .slice(0, 20);
  }, [props.options, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    setActiveIndex((current) =>
      visibleOptions.length === 0
        ? 0
        : Math.min(current, visibleOptions.length - 1),
    );
  }, [visibleOptions.length]);

  useLayoutEffect(() => {
    if (!open) {
      return;
    }
    const option = optionRefs.current[activeIndex];
    if (typeof option?.scrollIntoView === "function") {
      option.scrollIntoView({
        block: "nearest",
      });
    }
  }, [activeIndex, open]);

  const commit = (option: NavigationGitCommitSummary): void => {
    props.onChange(option.sha);
    setOpen(false);
  };

  const handleKeyDown = (
    event: ReactKeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === "ArrowDown") {
      if (visibleOptions.length === 0) {
        return;
      }
      event.preventDefault();
      const wasOpen = open;
      setOpen(true);
      setActiveIndex((current) =>
        wasOpen ? Math.min(visibleOptions.length - 1, current + 1) : 0,
      );
      return;
    }
    if (event.key === "ArrowUp") {
      if (visibleOptions.length === 0) {
        return;
      }
      event.preventDefault();
      const wasOpen = open;
      setOpen(true);
      setActiveIndex((current) => Math.max(0, current - 1));
      if (!wasOpen) {
        setActiveIndex(visibleOptions.length - 1);
      }
      return;
    }
    if (event.key === "Enter" && open) {
      const option = visibleOptions[activeIndex];
      if (option) {
        event.preventDefault();
        commit(option);
      }
      return;
    }
    if (event.key === "Escape") {
      if (shouldShowMenu) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    }
  };

  const shouldShowMenu = open && visibleOptions.length > 0;
  const activeOptionId = shouldShowMenu
    ? `${listboxId}-option-${activeIndex}`
    : undefined;

  const menuNode = shouldShowMenu ? (
    <div
      aria-label="Recent commits"
      className={`review-commit-picker__menu${
        portal ? " review-commit-picker__menu--portal" : ""
      }`}
      id={listboxId}
      ref={menuRef}
      role="listbox"
      style={portal ? portalPlacement : undefined}
    >
      {visibleOptions.map((option, index) => {
        const relativeTime = formatBranchRelativeTime(
          option.committedAt,
          nowMs,
        );
        return (
          <button
            aria-label={`${option.shortSha} ${option.subject}`}
            aria-selected={option.sha === props.value.trim()}
            className={[
              "review-commit-picker__option",
              index === activeIndex ? "is-active" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            id={`${listboxId}-option-${index}`}
            key={option.sha}
            ref={(element) => {
              optionRefs.current[index] = element;
            }}
            role="option"
            tabIndex={-1}
            type="button"
            onClick={() => commit(option)}
            onMouseEnter={() => setActiveIndex(index)}
          >
            <span className="review-commit-picker__sha">
              {option.shortSha}
            </span>
            <span className="review-commit-picker__subject">
              {option.subject || "Untitled commit"}
            </span>
            {relativeTime ? (
              <span
                aria-hidden="true"
                className="review-commit-picker__time"
              >
                {relativeTime}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  ) : null;

  return (
    <div className="review-commit-picker" ref={ref}>
      <label htmlFor={inputId}>Commit SHA</label>
      <input
        aria-autocomplete="list"
        aria-activedescendant={activeOptionId}
        aria-controls={shouldShowMenu ? listboxId : undefined}
        aria-expanded={shouldShowMenu}
        aria-haspopup="listbox"
        className="composer__review-input"
        id={inputId}
        ref={props.inputRef}
        role="combobox"
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
          setOpen(true);
        }}
        onClick={() => {
          setActiveIndex(0);
          setOpen(visibleOptions.length > 0);
        }}
        onFocus={() => {
          setActiveIndex(0);
          setOpen(visibleOptions.length > 0);
        }}
        onKeyDown={handleKeyDown}
      />
      {portal && menuNode
        ? createPortal(menuNode, props.portalContainerRef?.current ?? document.body)
        : menuNode}
    </div>
  );
}

function ComposerApplicationButton(props: {
  application: DesktopApplicationDiscoveryCandidate;
  label: string;
  onOpen: (application: DesktopApplicationDiscoveryCandidate) => Promise<void>;
}) {
  // A real OS icon (iconDataUrl) is a recognizable brand mark, so collapse to
  // an icon-only chip — the name stays available via aria-label + tooltip.
  // Fallback glyphs keep the text label, since a generic editor/terminal glyph
  // alone is ambiguous.
  const hasRealIcon = Boolean(props.application.iconDataUrl);
  return (
    <button
      aria-label={props.application.name}
      className={
        hasRealIcon
          ? "composer__application-button composer__application-button--icon-only"
          : "composer__application-button"
      }
      title={`Open workspace in ${props.application.name}`}
      type="button"
      onClick={() => {
        void props.onOpen(props.application);
      }}
    >
      <AppIcon
        application={props.application}
        className="composer__application-icon"
        size={16}
      />
      {hasRealIcon ? null : <span>{props.label}</span>}
    </button>
  );
}

export const Composer = memo(function Composer(props: ComposerProps) {
  const view = useComposerController(props);
  // Save draft as prompt (thread options) opens its dialog through this host.
  return (
    <SavePromptHost desktopApi={props.desktopApi} project={composerSavePromptProject(props)}>
      <ComposerView render={view} />
    </SavePromptHost>
  );
});

function useScopedComposerError<Meta = undefined>(scopeKey: string) {
  const [slot, setSlot] = useState<ScopedErrorSlot<Meta>>(createEmptyScopedErrorSlot);
  const liveScopeKeyRef = useRef(scopeKey);
  liveScopeKeyRef.current = scopeKey;

  useEffect(() => {
    setSlot((current) => pruneScopedErrorSlot(current, scopeKey));
  }, [scopeKey]);

  const setError = useCallback(
    (message?: string, meta?: Meta) => {
      if (liveScopeKeyRef.current !== scopeKey) return;
      setSlot((current) => setScopedErrorSlot(current, scopeKey, message, meta));
    },
    [scopeKey],
  );

  const clearError = useCallback(() => {
    setSlot((current) => clearScopedErrorSlot(current, scopeKey));
  }, [scopeKey]);

  return {
    active: readScopedErrorSlot(slot, scopeKey),
    setError,
    clearError,
  };
}

function useComposerAutocompleteEffects({
  skillQuery, slashQuery, directoryQuery, directoryKey, threadId,
  rawHashReferenceQuery, federatedHashSearchSettled, localHashSearchSettled, hashOptionCount,
  draft, autocompleteKey, dismissedAutocompleteKey, setActiveSkillIndex, setSelectedSlashId,
  setActiveDirectoryRefIndex, setColdHashAnchors, setDismissedAutocompleteKey,
}: {
  skillQuery: string | undefined;
  slashQuery: string | undefined;
  directoryQuery: string | undefined;
  directoryKey: string | undefined;
  threadId: string | undefined;
  rawHashReferenceQuery: string | undefined;
  federatedHashSearchSettled: boolean;
  localHashSearchSettled: boolean;
  hashOptionCount: number;
  draft: string;
  autocompleteKey: string | undefined;
  dismissedAutocompleteKey: string | undefined;
  setActiveSkillIndex: Dispatch<SetStateAction<number>>;
  setSelectedSlashId: Dispatch<SetStateAction<string | undefined>>;
  setActiveDirectoryRefIndex: Dispatch<SetStateAction<number>>;
  setColdHashAnchors: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setDismissedAutocompleteKey: Dispatch<SetStateAction<string | undefined>>;
}): void {
  useEffect(() => {
    setActiveSkillIndex(0);
  }, [skillQuery, directoryKey, threadId, setActiveSkillIndex]);

  useEffect(() => {
    setSelectedSlashId(undefined);
  }, [slashQuery, directoryKey, threadId, setSelectedSlashId]);

  useEffect(() => {
    setActiveDirectoryRefIndex(0);
  }, [directoryQuery, directoryKey, threadId, setActiveDirectoryRefIndex]);

  // Retire a `#` that has run long with nothing to show. Matching is
  // monotonic (see HASH_ANCHOR_COLD_QUERY_LENGTH), so an empty result set
  // past the threshold is terminal for this anchor, not a lull — every
  // longer query is a subset of one that already matched nothing.
  useEffect(() => {
    if (
      rawHashReferenceQuery === undefined
      || rawHashReferenceQuery.length < HASH_ANCHOR_COLD_QUERY_LENGTH
      // A slow peer must not retire a live anchor: "empty" only counts
      // once the federated search has answered for this exact query,
      // otherwise the anchor dies a beat before the remote rows land.
      || !federatedHashSearchSettled
      || !localHashSearchSettled
      || hashOptionCount > 0
    ) {
      return;
    }

    setColdHashAnchors((current) =>
      retireHashReferenceQuery(current, rawHashReferenceQuery),
    );
  }, [
    federatedHashSearchSettled,
    localHashSearchSettled,
    hashOptionCount,
    rawHashReferenceQuery,
    setColdHashAnchors,
  ]);

  // Cold anchors belong to one composing session. Forget them when the
  // draft empties (sent or cleared) or the composer switches threads, so
  // a run that matched nothing an hour ago cannot suppress a `#` against
  // a thread list that has moved on since.
  useEffect(() => {
    if (draft.trim().length > 0) {
      return;
    }
    setColdHashAnchors((current) => (current.size === 0 ? current : new Set()));
  }, [draft, setColdHashAnchors]);

  useEffect(() => {
    setColdHashAnchors((current) => (current.size === 0 ? current : new Set()));
  }, [directoryKey, threadId, setColdHashAnchors]);

  useEffect(() => {
    if (!dismissedAutocompleteKey) {
      return;
    }

    if (!autocompleteKey || autocompleteKey !== dismissedAutocompleteKey) {
      setDismissedAutocompleteKey(undefined);
    }
  }, [autocompleteKey, dismissedAutocompleteKey, setDismissedAutocompleteKey]);
}

function resolveComposerCommandSupport(
  props: ComposerProps,
  isLaunchpad: boolean,
  backend: BackendSummary | undefined,
) {
  const compactCommand = findComposerCompactCommand(
    props.providerCommands,
    props.thread?.source,
  );
  const supportsCompactCommand = Boolean(compactCommand);
  const supportsForkCommand = Boolean(
    !isLaunchpad
    && props.thread
    && backend?.capabilities.forkThread
    && props.onForkThread,
  );
  const supportsSubthreadCommand = Boolean(
    !isLaunchpad && props.thread && props.onCreateSubthread,
  );
  const supportsMcpInventory =
    !isLaunchpad
    && props.thread?.source === "codex"
    && Boolean(props.onShowMcpInventory);
  // The menu row also serves Claude. `/mcp` stays Codex-only: Claude Code
  // has its own `/mcp` command.
  const mcpInventoryAgent =
    !isLaunchpad
    && props.onShowMcpInventory
    && (props.thread?.source === "codex" || props.thread?.source === "claude")
      ? props.thread.source
      : undefined;
  return {
    compactCommand,
    supportsCompactCommand,
    supportsForkCommand,
    supportsSubthreadCommand,
    supportsMcpInventory,
    mcpInventoryAgent,
  };
}

function useComposerController(props: ComposerProps) {
  const configurationReadOnly = Boolean(props.thread) && props.threadConfigurationReady === false;
  const preview = configurationReadOnly ? props.threadConfigurationPreview : undefined;
  const controlRuntime = props.thread?.codexEnvironmentRuntime ?? preview?.codexEnvironmentRuntime;
  const controlSkillProfile = props.thread?.codexSkillProfile ?? preview?.codexSkillProfile;
  const [agentPresetScope, setAgentPresetScope] = useState<string>();
  // These unconditional local hooks keep the original controller lifetime
  // and hook order. Their snapshots belong to this render; JSX runs after
  // the controller returns.
  const {
    nativeVoiceApi,
    nativeVoiceThreadId,
    threadLinks,
    pullRequestLinks,
    rendererFederationTarget,
    filesystemFederationTarget,
    filesystemAuthorityKey,
    recentFileAuthorityKeyRef,
    inputRef,
    focusComposerInput,
    setComposerFormElement,
    inputWrapRef,
    autocompleteListRef,
    activeTurnIdRef,
    confirmedActiveTurnIdRef,
    terminalTurnKeysRef,
    queuedRowActionIdsRef,
    activeReviewTurnIdRef,
    inFlightReviewSubmissionRef,
    autocompleteOptionRefs,
    reviewOptionRefs,
    reviewCommitInputRef,
    reviewCustomTextareaRef,
    reviewPullRequestInputRef,
    skillListboxId,
    slashListboxId,
    directoryRefListboxId,
    hashReferenceListboxId,
    hydratedLaunchpadKeyRef,
    activeAcpLaunchpadRefreshKeyRef,
    pendingProviderSelectionKeyRef,
    latestLaunchpadRef,
    desktopApiRef,
    referenceInspector,
    pendingProgrammaticComposerChangeRef,
    composerScopeKey,
    failureScope,
    prAutoDispatchPending,
    draftStore,
    draftStoreHydrationVersion,
    rewoundPromptScope,
    setRewoundPromptScope,
    rewoundPromptShownRef,
    activeComposerScopeKeyRef,
    editorScope,
    setEditorScope,
    editorScopeKey,
    editorRemountSequenceRef,
    pasteScopeRef,
    pendingDraftRetargetRef,
    launchpadMaterializingRef,
    recoveryCycleRef,
    recoveryEligibilityVersionRef,
    recoveryLookupSequenceRef,
    recoveringDraftRef,
    composerSelectionRequestSequenceRef,
    deletedSkillTokenHistoryRef,
    latestDraftSnapshotRef,
    launchpadUpdateRef,
    draft,
    setDraft,
    editorDocument,
    setEditorDocument,
    workspaceMenuOpen,
    setWorkspaceMenuOpen,
    scheduleMenuOpen,
    setScheduleMenuOpen,
    scheduleMenuRef,
    scheduleMenuListRef,
    scheduleMenuTriggerRef,
    addReferenceMenuOpen,
    setAddReferenceMenuOpen,
    composerRowFold,
    threadOptionsTriggerRef,
    prMenuOpenRequest,
    setPrMenuOpenRequest,
    setRecentFileReferenceState,
    recentFileReferences,
    scheduleTick,
    setScheduleTick,
    scheduleNow,
    scheduledDraftSendAt,
    setScheduledDraftSendAt,
    scheduleArmed,
    setScheduleArmed,
    handoffDialog,
    setHandoffDialog,
    localHandoffStrategy,
    setLocalHandoffStrategy,
    worktreeHandoffStrategy,
    setWorktreeHandoffStrategy,
    leaveLocalBranch,
    setLeaveLocalBranch,
    leaveSourceBranch,
    setLeaveSourceBranch,
    newLocalBranch,
    setNewLocalBranch,
    pickedFreshBaseRef,
    setFreshBaseRef,
    freshBranchName,
    setFreshBranchName,
    projectTargetPath,
    setProjectTargetPath,
    setProjectSearch,
    projectDestinations,
    projectDestinationsLoaded,
    projectDirectories,
    projectDestinationInputId,
    handoffError,
    setHandoffError,
    handoffSubmitting,
    setHandoffSubmitting,
    sending,
    sendingRef,
    updateSending,
    preparingSend,
    setPreparingSend,
    sendPreparationRef,
    cancelSendPreparation,
    interrupting,
    setInterrupting,
    steering,
    setSteering,
    steeringRequestIdRef,
    pendingSteerAutoAdmissionAttemptIdRef,
    queuedTurns,
    setQueuedTurnsState,
    queuedAutoReleaseAttemptIdRef,
    queueCurrentDraftInFlightRef,
    pendingSteerCreationInFlightRef,
    turnPayloadPreparationInFlightRef,
    pendingSteer,
    setPendingSteerState,
    activeTurnId,
    setActiveTurnId,
    sendErrorState,
    sendError,
    setSendError,
    clearSendError,
    setForkingScopeKey,
    forking,
    forkSubmissionInFlightRef,
    agentThreadErrorState,
    setAgentThreadError,
    clearAgentThreadError,
    jobMonitorCreationErrorState,
    setJobMonitorCreationError,
    clearJobMonitorCreationError,
    environmentError,
    setEnvironmentError,
    clearEnvironmentError,
    environmentSetupRetrying,
    setEnvironmentSetupRetrying,
    threadEnvSelecting,
    threadEnvFailure,
    threadEnvSelections,
    agentThreadSaving,
    setAgentThreadSaving,
    applicationOpenErrorState,
    setApplicationOpenError,
    clearApplicationOpenError,
    threadEnvActionStarting,
    imageAttachments,
    setImageAttachments,
    pendingImageBatchesRef,
    preparingImages,
    updatePendingImageBatches,
    fileAttachments,
    setFileAttachments,
    remoteFilePushTarget,
    remoteCopySourcesRef,
    canPushRemoteFiles,
    remoteFileUploads,
    nativeFilePickerBlockedReason,
    getImageSignature,
    expandedStripItemKey,
    setExpandedStripItemKey,
    planModeEnabled,
    setPlanModeEnabled,
    setPlanModeForScope,
    skillTokens,
    setSkillTokens,
    referenceInspectionCacheRef,
    referenceInspectionInFlightRef,
    inspectedPdfReferencePaths,
    setInspectedPdfReferencePaths,
    composerPdfPreviewStates,
    setComposerPdfPreviewStates,
    composerPdfPreviewStatesRef,
    composerPdfPreviewRequestIdsRef,
    composerSelectionRequest,
    setComposerSelectionRequest,
    activeSkillIndex,
    setActiveSkillIndex,
    selectedSlashId,
    setSelectedSlashId,
    activeDirectoryRefIndex,
    setActiveDirectoryRefIndex,
    dismissedAutocompleteKey,
    setDismissedAutocompleteKey,
    clearThreadEnvActionStarting,
    showThreadEnvActionStarting,
    finishThreadEnvActionStarting,
    autocompleteLayout,
    setAutocompleteLayout,
    activeOptimisticMessageId,
    setActiveOptimisticMessageId,
    reviewConfig,
    setReviewConfig,
    reviewerRecentsState,
    setReviewerRecentsState,
    reviewerAuthorityKeyRef,
    isLaunchpad,
    launchpad,
  } = useComposerSessionState();
  const newThreadRecentLists = useNewThreadRecents({
    api: props.desktopApi,
    enabled: Boolean(props.launchpad),
    federationTarget: props.launchpad?.federationTarget ?? readRendererFederationTarget(),
  });
  // Counts the times a card brought the review panel up, so each one
  // replays the panel's arrival, including Show from a waiting card.
  const [reviewPanelArrival, setReviewPanelArrival] = useState(0);
  const reviewConfigRef = useRef<HTMLFieldSetElement>(null);
  // A card's panel opens at the window's foot, often below the fold of a
  // short window: bring it into view whenever a card brings it up.
  useEffect(() => {
    if (reviewPanelArrival === 0) return;
    reviewConfigRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [reviewPanelArrival]);
  const reviewSetupTodoId = reviewConfig?.reviewTodo?.id;

  function useComposerSessionState() {
    const nativeVoiceApi = isNativeVoiceApi(props.desktopApi) ? props.desktopApi : undefined;
    // Keep the bar so an already-open voice session or failed stop can be ended.
    const { threadId: nativeVoiceThreadId } = threadVoiceTarget(props.thread, props.launchpad);
    const threadLinks = useThreadLinks();
    const pullRequestLinks = usePullRequestLinks();
    const rendererFederationTarget = readRendererFederationTarget();
    const filesystemFederationTarget =
      props.thread?.federation?.ref.target
      ?? props.launchpad?.federationTarget
      ?? rendererFederationTarget;
    const filesystemAuthorityKey = filesystemFederationTarget?.scope === "remote"
      ? `remote:${filesystemFederationTarget.instanceId}`
      : "local";
    const recentFileAuthorityKeyRef = useRef(filesystemAuthorityKey);
    recentFileAuthorityKeyRef.current = filesystemAuthorityKey;
    const inputRef = useRef<ComposerInputHandle>(null);
    // A queued thumbnail's lightbox can close after its row has gone (the
    // message was sent); focus then comes back to the input. Focus
    // synchronously so focus retention and fallback handoffs settle in the
    // same turn instead of queuing a next-frame focus that can steal focus
    // after the user or another control has already moved it elsewhere.
    const focusComposerInput = (): void => inputRef.current?.focus({ synchronous: true });
    // A control that removes itself while focused (a review target that
    // starts the review, Start review, Remove on an attachment) hands the
    // keyboard back to the input instead of dropping it on <body>.
    const [composerFormElement, setComposerFormElement] = useState<HTMLFormElement | null>(null);
    useComposerFocusRetention(composerFormElement, focusComposerInput);
    const inputWrapRef = useRef<HTMLDivElement>(null);
    const autocompleteListRef = useRef<HTMLDivElement>(null);
    const activeTurnIdRef = useRef<string | undefined>(props.activeTurnId);
    const confirmedActiveTurnIdRef = useRef<string | undefined>(
      props.activeTurnConfirmed ? props.activeTurnId : undefined,
    );
    const terminalTurnKeysRef = useRef(new Set<string>());
    // Queued rows with an owner-side Edit or Delete in flight. A second click
    // would cancel an entry the first already took and report it as no longer
    // waiting.
    const queuedRowActionIdsRef = useRef(new Set<string>());
    const activeReviewTurnIdRef = useRef<string | undefined>(undefined);
    const inFlightReviewSubmissionRef = useRef<{ key: string; scopeKey: string } | undefined>(undefined);
    const autocompleteOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const reviewOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const reviewCommitInputRef = useRef<HTMLInputElement | null>(null);
    const reviewCustomTextareaRef = useRef<HTMLTextAreaElement | null>(null);
    const reviewPullRequestInputRef = useRef<HTMLInputElement | null>(null);
    const skillListboxId = useId();
    const slashListboxId = useId();
    const directoryRefListboxId = useId();
    const hashReferenceListboxId = useId();
    const hydratedLaunchpadKeyRef = useRef<string | undefined>(undefined);
    const activeAcpLaunchpadRefreshKeyRef = useRef<string | undefined>(undefined);
    const pendingProviderSelectionKeyRef = useRef<string | undefined>(undefined);
    const latestLaunchpadRef =
      useRef<NavigationLaunchpadDraft | undefined>(props.launchpad);
    latestLaunchpadRef.current = props.launchpad;
    const desktopApiRef = useRef(props.desktopApi);
    desktopApiRef.current = props.desktopApi;
    const referenceInspector = props.desktopApi?.inspectPdfReferencePaths;
    const pendingProgrammaticComposerChangeRef =
      useRef<PendingProgrammaticComposerChange | undefined>(undefined);
    const composerScopeKey = props.launchpad
      ? props.launchpadComposerScopeKey ?? buildLaunchpadComposerScopeKey(
          props.launchpad.directoryKey,
          props.launchpad.federationTarget ?? rendererFederationTarget,
        )
      : props.thread
        ? buildThreadComposerScopeKey(props.thread.source, props.thread.id, props.thread.federation?.ref.target ?? rendererFederationTarget ?? { scope: "local" })
        : "empty";
    const failureTarget = props.thread?.federation?.ref.target ?? rendererFederationTarget;
    const failureScope = props.thread
      ? turnFailureScopeKey(props.thread.source, props.thread.id,
          failureTarget?.scope === "remote" ? failureTarget.instanceId : undefined)
      : undefined;
    const prAutoDispatchPending = props.thread?.prAutoDispatchPending;
    const localDraftStore = useComposerDraftStore();
    const draftStore = useOwnedComposerDraftStore(
      props.draftStore ?? localDraftStore,
      composerScopeKey,
      props.thread ? {
        backend: props.thread.source,
        threadId: props.thread.id,
        target: props.thread.federation?.ref.target ?? rendererFederationTarget ?? { scope: "local" },
      } : undefined,
    );
    const draftStoreHydrationVersion = draftStore.hydrationVersion ?? 0;
    const savedInitialDraft = draftStore.get(composerScopeKey);
    // The one-shot restore request can be retired while the draft's origin
    // survives in its snapshot, including across composer remounts.
    const [rewoundPromptScope, setRewoundPromptScope] = useState<string | undefined>(
      savedInitialDraft?.rewoundPrompt ? composerScopeKey : undefined,
    );
    const rewoundPromptShownRef = useRef(Boolean(savedInitialDraft?.rewoundPrompt));
    const savedInitialQueuedTurns = props.thread || props.launchpad
      ? draftStore.getQueuedTurns(composerScopeKey)
      : undefined;
    const savedInitialPendingSteer = props.thread
      ? draftStore.getPendingSteer(composerScopeKey)
      : undefined;
    // A starting launchpad carries the submitted message as startup context.
    // None of it is an unsent draft. In particular, mounting Tiptap with its
    // old document and an empty value publishes that document back as an edit
    // before the launchpad hydration effect can clear it.
    const initialLaunchpad = props.launchpadMaterializing ? undefined : props.launchpad;
    const hydratedInitialLaunchpad =
      savedInitialDraft || !initialLaunchpad
        ? undefined
        : hydrateComposerDraft(
            initialLaunchpad.prompt ?? "",
            props.skills,
            threadLinks,
            pullRequestLinks,
          );
    const activeComposerScopeKeyRef = useRef(composerScopeKey);
    const [editorScope, setEditorScope] = useState({ key: composerScopeKey, scopeKey: composerScopeKey });
    const editorScopeKey = editorScope.key;
    useLaunchpadComposerFocusHandoff(draftStore, composerScopeKey, editorScopeKey, inputRef, inputWrapRef);
    const editorRemountSequenceRef = useRef(0);
    const pasteScopeRef = useRef({ key: composerScopeKey, version: 0 });
    const pendingDraftRetargetRef = useRef<
      | {
          snapshot: ComposerDraftSnapshot;
          sourceScopeKey: string;
          targetScopeKey: string;
        }
      | undefined
    >(undefined);
    const launchpadMaterializingRef = useRef(props.launchpadMaterializing);
    launchpadMaterializingRef.current = props.launchpadMaterializing;
    const recoveryCycleRef = useRef<{
      activeIndex?: number;
      candidates: ComposerDraftSnapshot[];
      scopeKey: string;
    } | undefined>(undefined);
    const recoveryEligibilityVersionRef = useRef(0);
    const recoveryLookupSequenceRef = useRef(0);
    const recoveringDraftRef = useRef(false);
    const composerSelectionRequestSequenceRef = useRef(0);
    const deletedSkillTokenHistoryRef = useRef<DeletedSkillTokenHistoryEntry[]>([]);
    const latestDraftSnapshotRef = useRef<{
      scopeKey: string;
      snapshot: ComposerDraftSnapshot;
    }>({
      scopeKey: composerScopeKey,
      snapshot: {
        draft: savedInitialDraft?.draft ?? hydratedInitialLaunchpad?.draft ?? "",
        editorDocument:
          savedInitialDraft?.editorDocument ??
          (initialLaunchpad?.editorDocument as JSONContent | undefined),
        imageAttachments:
          savedInitialDraft?.imageAttachments ??
          initialLaunchpad?.imageAttachments ??
          [],
        fileAttachments:
          savedInitialDraft?.fileAttachments ??
          initialLaunchpad?.fileAttachments ??
          [],
        skillTokens:
          savedInitialDraft?.skillTokens ?? hydratedInitialLaunchpad?.skillTokens ?? [],
      },
    });
    const launchpadUpdateRef = useRef(props.onUpdateLaunchpad);
    const [draft, setDraft] = useState(
      latestDraftSnapshotRef.current.snapshot.draft
    );
    const [editorDocument, setEditorDocument] = useState(
      latestDraftSnapshotRef.current.snapshot.editorDocument
    );
    const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
    const {
      scheduleMenuOpen,
      setScheduleMenuOpen,
      scheduleMenuRef,
      scheduleMenuListRef,
      scheduleMenuTriggerRef,
    } = useComposerScheduleMenu();
    const [addReferenceMenuOpen, setAddReferenceMenuOpen] = useState(false);
    // Which control tiers the row has folded into ⋮; see `useComposerRowFold`.
    const composerRowFold = useComposerRowFold();
    // Folded controls whose popovers open from ⋮ anchor to its trigger.
    const threadOptionsTriggerRef = useRef<HTMLButtonElement>(null);
    const [prMenuOpenRequest, setPrMenuOpenRequest] = useState(0);
    // Recently referenced files for the reference picker's Files tab —
    // loaded lazily from the main process each time the picker opens.
    const [recentFileReferenceState, setRecentFileReferenceState] = useState<{
      authorityKey: string;
      files: ReferencePickerFile[];
    }>({ authorityKey: filesystemAuthorityKey, files: [] });
    const recentFileReferences =
      recentFileReferenceState.authorityKey === filesystemAuthorityKey
        ? recentFileReferenceState.files
        : [];
    // The state only schedules the next countdown render. It must not be used as
    // the clock itself: a newly received schedule can arrive long after the
    // previous tick, briefly making its first countdown look much too long.
    const [scheduleTick, setScheduleTick] = useState(0);
    const scheduleNow = Date.now();
    const [scheduledDraftSendAt, setScheduledDraftSendAt] = useState<
      number | undefined
    >();
    // Whether the pending draft schedule (when one exists, e.g. after editing a
    // scheduled item) is "armed". Armed → Send keeps the schedule (send later);
    // unarmed → Send sends now. Defaults armed so a freshly-loaded schedule is
    // preserved unless the operator explicitly unchecks it.
    const [scheduleArmed, setScheduleArmed] = useState(true);
    const {
      handoffDialog,
      setHandoffDialog,
      localHandoffStrategy,
      setLocalHandoffStrategy,
      worktreeHandoffStrategy,
      setWorktreeHandoffStrategy,
      leaveLocalBranch,
      setLeaveLocalBranch,
      leaveSourceBranch,
      setLeaveSourceBranch,
      newLocalBranch,
      setNewLocalBranch,
      pickedFreshBaseRef,
      setFreshBaseRef,
      freshBranchName,
      setFreshBranchName,
      projectTargetPath,
      setProjectTargetPath,
      setProjectSearch,
      projectDestinations,
      projectDestinationsLoaded,
      projectDirectories,
      projectDestinationInputId,
      handoffError,
      setHandoffError,
      handoffSubmitting,
      setHandoffSubmitting,
    } = useComposerWorkspaceHandoffState({ desktopApi: props.desktopApi, filesystemFederationTarget, filesystemAuthorityKey });
    const {
      sending,
      sendingRef,
      updateSending,
      preparingSend,
      setPreparingSend,
      sendPreparationRef,
      cancelSendPreparation,
    } = useComposerSendPreparation(composerScopeKey);
    const [interrupting, setInterrupting] = useState(false);
    const [steering, setSteering] = useState(false);
    // React state only drives presentation. This ref synchronously suppresses
    // duplicate renderer calls; the registry request ID provides the durable
    // idempotency boundary shared with messaging.
    const steeringRequestIdRef = useRef<string | undefined>(undefined);
    const pendingSteerAutoAdmissionAttemptIdRef = useRef<string | undefined>(
      undefined,
    );
    const [queuedTurns, setQueuedTurnsState] = useState<QueuedTurnDraft[]>(
      savedInitialQueuedTurns ?? []
    );
    const queuedAutoReleaseAttemptIdRef = useRef<string | undefined>(undefined);
    const queueCurrentDraftInFlightRef = useRef(false);
    // The thread whose steer is being prepared. Switching threads keeps it.
    const pendingSteerCreationInFlightRef = useRef<string>(undefined);
    const turnPayloadPreparationInFlightRef = useRef(false);
    const [pendingSteer, setPendingSteerState] = useState<
      PendingSteerDraft | undefined
    >(
      savedInitialPendingSteer
        ? { ...savedInitialPendingSteer, status: "pending" }
        : undefined
    );
    const [activeTurnId, setActiveTurnId] = useState<string | undefined>(
      props.activeTurnId
    );
    // Each composer-local error is bound to the scope key where its action
    // started, increments its occurrence on every report (so repeated sync
    // failures reappear after dismissal), ignores late async rejections after
    // switching scopes, and clears immediately when dismissed or pruned.
    const {
      active: sendErrorState,
      setError: setSendError,
      clearError: clearSendError,
    } = useScopedComposerError(composerScopeKey);
    const sendError = sendErrorState?.message;
    const [forkingScopeKey, setForkingScopeKey] = useState<string>();
    const forking = forkingScopeKey === composerScopeKey;
    const forkSubmissionInFlightRef = useRef(false);
    const {
      active: agentThreadErrorState,
      setError: setAgentThreadError,
      clearError: clearAgentThreadError,
    } = useScopedComposerError(composerScopeKey);
    const {
      active: jobMonitorCreationErrorState,
      setError: setJobMonitorCreationError,
      clearError: clearJobMonitorCreationError,
    } = useScopedComposerError(composerScopeKey);
    // A Run command's failure. A failed environment choice is the thread's
    // (`threadEnvFailure`), shared with Details › Thread › Environment.
    const {
      active: environmentError,
      setError: setEnvironmentErrorSlot,
      clearError: clearEnvironmentError,
    } = useScopedComposerError(composerScopeKey);
    const setEnvironmentError = useCallback(
      (next?: { message: string }) => {
        setEnvironmentErrorSlot(next?.message);
      },
      [setEnvironmentErrorSlot],
    );
    const [environmentSetupRetrying, setEnvironmentSetupRetrying] = useState(false);
    // Shared with Details › Thread › Environment, which can make the same
    // choice; the hook drops it once the thread's runtime catches up.
    const {
      selection: threadEnvSelecting,
      failure: threadEnvFailure,
      store: threadEnvSelections,
    } = useEnvironmentSelection(props.thread);
    const [agentThreadSaving, setAgentThreadSaving] = useState(false);
    const {
      active: applicationOpenErrorState,
      setError: setApplicationOpenError,
      clearError: clearApplicationOpenError,
    } = useScopedComposerError(composerScopeKey);
    const [threadEnvActionStarting, setThreadEnvActionStartingState] =
      useState<ThreadEnvActionStartingKey>();
    const threadEnvActionStartingRef =
      useRef<ThreadEnvActionStartingKey | undefined>(undefined);
    const threadEnvActionStartingTimeoutRef = useRef<number | undefined>(undefined);
    const [imageAttachments, setImageAttachments] = useState<ComposerImageAttachment[]>(
      latestDraftSnapshotRef.current.snapshot.imageAttachments
    );
    const pendingImageBatchesRef = useRef(new Map<{ scopeKey: string }, number>());
    const [pendingImageBatches, setPendingImageBatches] = useState(
      pendingImageBatchesRef.current,
    );
    const preparingImages = Array.from(pendingImageBatches.keys()).some(
      (destination) => destination.scopeKey === composerScopeKey,
    );
    const updatePendingImageBatches = (destination: { scopeKey: string }, delta: number): void => {
      const next = new Map(pendingImageBatchesRef.current);
      const count = (next.get(destination) ?? 0) + delta;
      if (count > 0) next.set(destination, count);
      else next.delete(destination);
      pendingImageBatchesRef.current = next;
      setPendingImageBatches(next);
    };
    const [fileAttachments, setFileAttachments] = useState<ComposerFileAttachment[]>(
      latestDraftSnapshotRef.current.snapshot.fileAttachments ?? []
    );
    // A remote thread's owner reads attachments from its own disk, so a file
    // from this machine is first copied there over federation file push.
    const remoteFileTarget = filesystemFederationTarget?.scope === "remote"
      ? filesystemFederationTarget
      : undefined;
    const { health: remoteFileTargetHealth } = useFederationHealth({
      desktopApi: props.desktopApi,
      enabled: remoteFileTarget !== undefined,
      suspended: remoteFileTarget === undefined,
    });
    const remoteFileTargetInstanceId = remoteFileTarget?.instanceId;
    const remoteFilePushTarget = useMemo(
      () => remoteFileTargetInstanceId
        ? resolveRemoteFilePushTarget(remoteFileTargetHealth, remoteFileTargetInstanceId)
        : undefined,
      [remoteFileTargetHealth, remoteFileTargetInstanceId],
    );
    // Owner path → the local file it was copied from, so dropping the same
    // file again reuses the copy that is already in the tray.
    const remoteCopySourcesRef = useRef(new Map<string, string>());
    const canPushRemoteFiles = Boolean(
      remoteFilePushTarget
        && props.desktopApi?.pushComposerFile
        && canPushToRemoteTarget(remoteFilePushTarget),
    );
    const remoteFileUploads = useRemoteFileUploads({
      desktopApi: props.desktopApi,
      target: remoteFileTarget,
      scopeKey: composerScopeKey,
      onUploaded: (files) => {
        for (const file of files) {
          remoteCopySourcesRef.current.set(file.path, file.sourcePath);
        }
        attachFilePaths(files.map((file) => file.path));
      },
    });
    // Why the native file actions are off here, or undefined when they work.
    const nativeFilePickerBlockedReason = !filesystemFederationTarget
      ? undefined
      : canPushRemoteFiles
        ? undefined
        : (remoteFilePushTarget && describeRemoteFilePushTooltip(remoteFilePushTarget))
          ?? REMOTE_NATIVE_PICKER_TOOLTIP;
    // Per-attachment content signature (`<size>:<hash>`) cache used to reject
    // exact-duplicate pastes. Computed lazily on first use and kept only in
    // memory — signatures are never part of the persisted draft snapshot.
    const imageSignatureCacheRef = useRef(new Map<string, string>());
    const getImageSignature = (attachment: ComposerImageAttachment): string => {
      const cache = imageSignatureCacheRef.current;
      const cached = cache.get(attachment.id);
      if (cached !== undefined) {
        return cached;
      }
      const signature = `${attachment.size}:${hashImageDataUrl(attachment.url)}`;
      cache.set(attachment.id, signature);
      return signature;
    };
    // Key of the attachment-strip item shown in the full-size lightbox
    // (`image:<id>` or `pdf:<path>`), or undefined when it is closed. A key,
    // not the item, so the gallery is derived from the strip as it stands and
    // paging walks the same thumbnails the operator sees.
    // Escape-to-close is owned by `ImageLightbox` itself.
    const [expandedStripItemKey, setExpandedStripItemKey] = useState<string>();
    // Plan is on per scope (see `withPlanMode`). A send that finishes after a
    // move to another thread changes only its own scope's Plan.
    const [planModeScopes, setPlanModeScopes] = useState<ReadonlySet<string>>(() => new Set());
    const planModeEnabled = planModeScopes.has(composerScopeKey);
    const setPlanModeEnabled = useCallback((next: SetStateAction<boolean>) => {
      setPlanModeScopes((scopes) => withPlanMode(
        scopes,
        composerScopeKey,
        typeof next === "function" ? next(scopes.has(composerScopeKey)) : next,
      ));
    }, [composerScopeKey]);
    const setPlanModeForScope = useCallback((scopeKey: string, on: boolean) => {
      setPlanModeScopes((scopes) => withPlanMode(scopes, scopeKey, on));
    }, []);
    const [skillTokens, setSkillTokens] = useState<ComposerSkillToken[]>(
      latestDraftSnapshotRef.current.snapshot.skillTokens
    );
    const referenceInspectionCacheRef = useRef(
      new Map<string, ComposerReferencePathInspection>(),
    );
    const referenceInspectionInFlightRef = useRef(new Map<string, Promise<void>>());
    const [inspectedPdfReferencePaths, setInspectedPdfReferencePaths] =
      useState<string[]>([]);
    // Preview pages are intentionally renderer-only state. Draft snapshots keep
    // only paths, and turn payload construction never reads this map.
    const [composerPdfPreviewStates, setComposerPdfPreviewStates] = useState(
      () => new Map<string, ComposerPdfPreviewState>(),
    );
    const composerPdfPreviewStatesRef = useRef(composerPdfPreviewStates);
    composerPdfPreviewStatesRef.current = composerPdfPreviewStates;
    const composerPdfPreviewRequestIdsRef = useRef(new Map<string, number>());
    const [composerSelectionRequest, setComposerSelectionRequest] = useState<{
      id: string;
      index: number;
    }>();
    const [activeSkillIndex, setActiveSkillIndex] = useState(0);
    const [selectedSlashId, setSelectedSlashId] = useState<string>();
    const [activeDirectoryRefIndex, setActiveDirectoryRefIndex] = useState(0);
    const [dismissedAutocompleteKey, setDismissedAutocompleteKey] = useState<string>();

    useEffect(() => {
      setEnvironmentSetupRetrying(false);
      setAgentThreadSaving(false);
    }, [composerScopeKey]);

    const setThreadEnvActionStarting = (
      next: ThreadEnvActionStartingKey | undefined,
    ): void => {
      threadEnvActionStartingRef.current = next;
      setThreadEnvActionStartingState(next);
    };

    const clearThreadEnvActionStarting = (
      key?: ThreadEnvActionStartingKey,
    ): void => {
      if (key && !sameThreadEnvActionStartingKey(threadEnvActionStartingRef.current, key)) {
        return;
      }
      if (threadEnvActionStartingTimeoutRef.current !== undefined) {
        window.clearTimeout(threadEnvActionStartingTimeoutRef.current);
        threadEnvActionStartingTimeoutRef.current = undefined;
      }
      setThreadEnvActionStarting(undefined);
    };

    const showThreadEnvActionStarting = (
      key: ThreadEnvActionStartingKey,
    ): void => {
      if (threadEnvActionStartingTimeoutRef.current !== undefined) {
        window.clearTimeout(threadEnvActionStartingTimeoutRef.current);
        threadEnvActionStartingTimeoutRef.current = undefined;
      }
      setThreadEnvActionStarting(key);
    };

    const finishThreadEnvActionStarting = (
      key: ThreadEnvActionStartingKey,
      elapsedMs: number,
    ): void => {
      if (!sameThreadEnvActionStartingKey(threadEnvActionStartingRef.current, key)) {
        return;
      }
      if (threadEnvActionStartingTimeoutRef.current !== undefined) {
        window.clearTimeout(threadEnvActionStartingTimeoutRef.current);
      }
      const remainingMs = Math.max(0, ENV_ACTION_RUN_CONFIRMATION_MS - elapsedMs);
      if (remainingMs === 0) {
        threadEnvActionStartingTimeoutRef.current = undefined;
        setThreadEnvActionStarting(undefined);
        return;
      }
      threadEnvActionStartingTimeoutRef.current = window.setTimeout(() => {
        if (!sameThreadEnvActionStartingKey(threadEnvActionStartingRef.current, key)) {
          return;
        }
        threadEnvActionStartingTimeoutRef.current = undefined;
        setThreadEnvActionStarting(undefined);
      }, remainingMs);
    };

    useEffect(() => {
      return () => {
        if (threadEnvActionStartingTimeoutRef.current !== undefined) {
          window.clearTimeout(threadEnvActionStartingTimeoutRef.current);
          threadEnvActionStartingTimeoutRef.current = undefined;
        }
      };
    }, []);
    const [autocompleteLayout, setAutocompleteLayout] = useState<{
      maxHeight: number;
      placement: "above" | "below";
    }>({ maxHeight: 320, placement: "above" });
    const [activeOptimisticMessageId, setActiveOptimisticMessageId] = useState<string>();
    const [reviewConfig, setReviewConfig] = useState<ReviewConfigState>();
    // Tagged with the owning instance the same way recent file references are:
    // a combination remembered on another instance names models that instance
    // has, so a response that lands after the thread changed must not paint.
    const [reviewerRecentsState, setReviewerRecentsState] = useState<{
      authorityKey: string;
      recents: ModelSettingsRecent[];
    }>({ authorityKey: "local", recents: [] });
    const reviewerAuthorityKeyRef = useRef("local");
    const isLaunchpad = Boolean(props.launchpad && props.directory);
    const launchpad = props.launchpad;
    // The transcript's Quote button adds to this draft once the editor
    // shows its thread.
    useComposerQuoteTarget(
      props.thread && editorScope.scopeKey === composerScopeKey
        ? threadSummaryIdentityKey(props.thread)
        : undefined,
      inputRef,
    );
    return {
      nativeVoiceApi,
      nativeVoiceThreadId,
      threadLinks,
      pullRequestLinks,
      rendererFederationTarget,
      filesystemFederationTarget,
      filesystemAuthorityKey,
      recentFileAuthorityKeyRef,
      inputRef,
      focusComposerInput,
      setComposerFormElement,
      inputWrapRef,
      autocompleteListRef,
      activeTurnIdRef,
      confirmedActiveTurnIdRef,
      terminalTurnKeysRef,
      queuedRowActionIdsRef,
      activeReviewTurnIdRef,
      inFlightReviewSubmissionRef,
      autocompleteOptionRefs,
      reviewOptionRefs,
      reviewCommitInputRef,
      reviewCustomTextareaRef,
      reviewPullRequestInputRef,
      skillListboxId,
      slashListboxId,
      directoryRefListboxId,
      hashReferenceListboxId,
      hydratedLaunchpadKeyRef,
      activeAcpLaunchpadRefreshKeyRef,
      pendingProviderSelectionKeyRef,
      latestLaunchpadRef,
      desktopApiRef,
      referenceInspector,
      pendingProgrammaticComposerChangeRef,
      composerScopeKey,
      failureScope,
      prAutoDispatchPending,
      draftStore,
      draftStoreHydrationVersion,
      rewoundPromptScope,
      setRewoundPromptScope,
      rewoundPromptShownRef,
      activeComposerScopeKeyRef,
      editorScope,
      setEditorScope,
      editorScopeKey,
      editorRemountSequenceRef,
      pasteScopeRef,
      pendingDraftRetargetRef,
      launchpadMaterializingRef,
      recoveryCycleRef,
      recoveryEligibilityVersionRef,
      recoveryLookupSequenceRef,
      recoveringDraftRef,
      composerSelectionRequestSequenceRef,
      deletedSkillTokenHistoryRef,
      latestDraftSnapshotRef,
      launchpadUpdateRef,
      draft,
      setDraft,
      editorDocument,
      setEditorDocument,
      workspaceMenuOpen,
      setWorkspaceMenuOpen,
      scheduleMenuOpen,
      setScheduleMenuOpen,
      scheduleMenuRef,
      scheduleMenuListRef,
      scheduleMenuTriggerRef,
      addReferenceMenuOpen,
      setAddReferenceMenuOpen,
      composerRowFold,
      threadOptionsTriggerRef,
      prMenuOpenRequest,
      setPrMenuOpenRequest,
      setRecentFileReferenceState,
      recentFileReferences,
      scheduleTick,
      setScheduleTick,
      scheduleNow,
      scheduledDraftSendAt,
      setScheduledDraftSendAt,
      scheduleArmed,
      setScheduleArmed,
      handoffDialog,
      setHandoffDialog,
      localHandoffStrategy,
      setLocalHandoffStrategy,
      worktreeHandoffStrategy,
      setWorktreeHandoffStrategy,
      leaveLocalBranch,
      setLeaveLocalBranch,
      leaveSourceBranch,
      setLeaveSourceBranch,
      newLocalBranch,
      setNewLocalBranch,
      pickedFreshBaseRef,
      setFreshBaseRef,
      freshBranchName,
      setFreshBranchName,
      projectTargetPath,
      setProjectTargetPath,
      setProjectSearch,
      projectDestinations,
      projectDestinationsLoaded,
      projectDirectories,
      projectDestinationInputId,
      handoffError,
      setHandoffError,
      handoffSubmitting,
      setHandoffSubmitting,
      sending,
      sendingRef,
      updateSending,
      preparingSend,
      setPreparingSend,
      sendPreparationRef,
      cancelSendPreparation,
      interrupting,
      setInterrupting,
      steering,
      setSteering,
      steeringRequestIdRef,
      pendingSteerAutoAdmissionAttemptIdRef,
      queuedTurns,
      setQueuedTurnsState,
      queuedAutoReleaseAttemptIdRef,
      queueCurrentDraftInFlightRef,
      pendingSteerCreationInFlightRef,
      turnPayloadPreparationInFlightRef,
      pendingSteer,
      setPendingSteerState,
      activeTurnId,
      setActiveTurnId,
      sendErrorState,
      sendError,
      setSendError,
      clearSendError,
      setForkingScopeKey,
      forking,
      forkSubmissionInFlightRef,
      agentThreadErrorState,
      setAgentThreadError,
      clearAgentThreadError,
      jobMonitorCreationErrorState,
      setJobMonitorCreationError,
      clearJobMonitorCreationError,
      environmentError,
      setEnvironmentError,
      clearEnvironmentError,
      environmentSetupRetrying,
      setEnvironmentSetupRetrying,
      threadEnvSelecting,
      threadEnvFailure,
      threadEnvSelections,
      agentThreadSaving,
      setAgentThreadSaving,
      applicationOpenErrorState,
      setApplicationOpenError,
      clearApplicationOpenError,
      threadEnvActionStarting,
      imageAttachments,
      setImageAttachments,
      pendingImageBatchesRef,
      preparingImages,
      updatePendingImageBatches,
      fileAttachments,
      setFileAttachments,
      remoteFilePushTarget,
      remoteCopySourcesRef,
      canPushRemoteFiles,
      remoteFileUploads,
      nativeFilePickerBlockedReason,
      getImageSignature,
      expandedStripItemKey,
      setExpandedStripItemKey,
      planModeEnabled,
      setPlanModeEnabled,
      setPlanModeForScope,
      skillTokens,
      setSkillTokens,
      referenceInspectionCacheRef,
      referenceInspectionInFlightRef,
      inspectedPdfReferencePaths,
      setInspectedPdfReferencePaths,
      composerPdfPreviewStates,
      setComposerPdfPreviewStates,
      composerPdfPreviewStatesRef,
      composerPdfPreviewRequestIdsRef,
      composerSelectionRequest,
      setComposerSelectionRequest,
      activeSkillIndex,
      setActiveSkillIndex,
      selectedSlashId,
      setSelectedSlashId,
      activeDirectoryRefIndex,
      setActiveDirectoryRefIndex,
      dismissedAutocompleteKey,
      setDismissedAutocompleteKey,
      clearThreadEnvActionStarting,
      showThreadEnvActionStarting,
      finishThreadEnvActionStarting,
      autocompleteLayout,
      setAutocompleteLayout,
      activeOptimisticMessageId,
      setActiveOptimisticMessageId,
      reviewConfig,
      setReviewConfig,
      reviewerRecentsState,
      setReviewerRecentsState,
      reviewerAuthorityKeyRef,
      isLaunchpad,
      launchpad,
    };
  }

  const backendsByKind = useMemo(
    () => new Map(props.backends?.map(summary => [summary.kind, summary])),
    [props.backends],
  );
  const backendKind = props.launchpad?.backend ?? props.thread?.source;
  const backend = backendKind && backendsByKind.get(backendKind);
  const supportsReview =
    backend?.kind.startsWith("acp:") === true
      ? backend.capabilities.startReview !== false
      : true;
  const {
    compactCommand,
    supportsCompactCommand,
    supportsForkCommand,
    supportsSubthreadCommand,
    supportsMcpInventory,
    mcpInventoryAgent,
  } = resolveComposerCommandSupport(props, isLaunchpad, backend);
  // No `/unlock`: a locked thread's composer is disabled, and its lock card
  // carries Unlock.
  const {
    supportsLockCommand,
    supportsArtifactCommand,
    lockCommandNote,
    artifactCommand,
  } = resolveLocalThreadSlashState(
    isLaunchpad,
    props.thread,
    props.onLockThread,
    props.onOpenArtifactReviewer,
    draft,
  );

  const selectionStart = Math.min(
    inputRef.current?.selectionStart ?? draft.length,
    draft.length,
  );
  const isDraftStoreScope = (scopeKey: string): boolean =>
    scopeKey === "empty" ||
    scopeKey.startsWith("thread:") ||
    scopeKey.startsWith("launchpad:");
  const canonicalDraft = useMemo(
    () => serializeDraftWithSkillTokens(draft, skillTokens),
    [draft, skillTokens]
  );
  // Claude maps Plan to its own read-only plan permission mode.
  const supportsPlanMode = PLAN_MODE_BACKENDS.has(props.launchpad?.backend ?? props.thread?.source ?? "");
  const codexGoalCommands = (props.launchpad?.backend ?? props.thread?.source) === "codex";
  const localGoalThreadId = codexGoalCommands && filesystemFederationTarget?.scope !== "remote"
    ? props.thread?.id
    : undefined;
  const goalControls = useComposerGoal(props.desktopApi, localGoalThreadId);
  const goalCommand = codexGoalCommands ? parseGoalCommand(canonicalDraft) : undefined;
  const goalNotice = (message: string, title = "Codex goal") => {
    showComposerNotice({ title, message });
  };
  const canonicalReferenceTokens = useMemo(
    () =>
      hydrateComposerDraft(
        canonicalDraft,
        props.skills,
        threadLinks,
        pullRequestLinks,
      ).skillTokens,
    [canonicalDraft, props.skills, pullRequestLinks, threadLinks],
  );
  const explicitReferencePaths = useMemo(
    () =>
      listExplicitComposerReferencePaths(fileAttachments, [
        ...skillTokens,
        ...canonicalReferenceTokens,
      ]),
    [canonicalReferenceTokens, fileAttachments, skillTokens],
  );
  const explicitReferencePathsKey = explicitReferencePaths.join("\u0000");
  const explicitReferenceTokenKey = useMemo(
    () =>
      [...skillTokens, ...canonicalReferenceTokens]
        .filter(
          (token) => token.kind === "file" || token.kind === "directory",
        )
        .map(
          (token) =>
            [token.kind, token.name, token.path ?? ""].join("\u0001"),
        )
        .sort()
        .join("\u0000"),
    [canonicalReferenceTokens, skillTokens],
  );
  const explicitReferencePathsRef = useRef(explicitReferencePaths);
  explicitReferencePathsRef.current = explicitReferencePaths;
  // Only the main-process magic-byte check identifies a PDF. In particular,
  // a regular file named `.pdf` must not opt into PDF preparation by suffix.
  const pdfReferencePaths = useMemo(() => {
    const explicitPaths = new Set(explicitReferencePaths);
    return inspectedPdfReferencePaths.filter((path) => explicitPaths.has(path));
  }, [explicitReferencePaths, inspectedPdfReferencePaths]);
  const inspectExplicitReferencePaths = useCallback(
    (
      paths: string[],
    ): ComposerReferenceInspection | Promise<ComposerReferenceInspection> => {
      const candidates = [...new Set(
        paths
          .map((path) => path.trim())
          .filter(Boolean),
      )].sort();
      if (candidates.length === 0) {
        return EMPTY_COMPOSER_REFERENCE_INSPECTION;
      }
      if (filesystemFederationTarget) {
        return EMPTY_COMPOSER_REFERENCE_INSPECTION;
      }

      const cache = referenceInspectionCacheRef.current;
      const inFlight = referenceInspectionInFlightRef.current;
      const inspector = desktopApiRef.current?.inspectPdfReferencePaths;
      const pathsToInspect: string[] = [];
      for (const candidate of candidates) {
        if (!cache.has(candidate) && !inFlight.has(candidate)) {
          pathsToInspect.push(candidate);
        }
      }

      if (inspector && pathsToInspect.length > 0) {
        const requestedPaths = [...pathsToInspect];
        const requestedPathSet = new Set(requestedPaths);
        const inspection = Promise.resolve()
          .then(async () => await inspector({ paths: requestedPaths }))
          .then((response) => {
            // `pdfPaths` is necessarily a file subset. Accepting it here also
            // keeps a renderer/main pair from adjacent app builds graceful
            // while the richer `filePaths` response rolls out.
            const returnedFilePaths = new Set(
              [
                ...(response.filePaths ?? []),
                ...response.pdfPaths,
              ].filter((path) => requestedPathSet.has(path)),
            );
            const returnedPdfPaths = new Set(
              response.pdfPaths.filter((path) => requestedPathSet.has(path)),
            );
            for (const path of requestedPaths) {
              cache.set(path, {
                isFile: returnedFilePaths.has(path),
                isPdf: returnedPdfPaths.has(path),
              });
            }
          })
          .catch(() => {
            for (const path of requestedPaths) {
              cache.set(path, { isFile: false, isPdf: false });
            }
          })
          .finally(() => {
            for (const path of requestedPaths) {
              if (inFlight.get(path) === inspection) {
                inFlight.delete(path);
              }
            }
          });
        for (const path of requestedPaths) {
          inFlight.set(path, inspection);
        }
      }

      const pendingInspections = [
        ...new Set(
          candidates
            .map((path) => inFlight.get(path))
            .filter((inspection): inspection is Promise<void> => Boolean(inspection)),
        ),
      ];
      const readCachedInspection = (): ComposerReferenceInspection => ({
        filePaths: candidates.filter((path) => cache.get(path)?.isFile),
        pdfPaths: candidates.filter((path) => cache.get(path)?.isPdf),
      });
      return pendingInspections.length > 0
        ? Promise.all(pendingInspections).then(readCachedInspection)
        : readCachedInspection();
    },
    [],
  );
  useEffect(() => {
    if (!explicitReferencePathsKey) {
      setInspectedPdfReferencePaths([]);
      return;
    }

    // Keep already-confirmed paths that remain explicit while a restored,
    // queued, or steer draft rehydrates its chips. That lets the ephemeral
    // preview state revalidate its file identity instead of flashing away
    // during a token-only rewrite; removed paths are filtered synchronously
    // by `pdfReferencePaths` above.
    setInspectedPdfReferencePaths((current) =>
      current.filter((path) => explicitReferencePathsRef.current.includes(path)),
    );
    let cancelled = false;
    void Promise.resolve(
      inspectExplicitReferencePaths(explicitReferencePathsRef.current),
    ).then((inspection) => {
      if (cancelled) {
        return;
      }
      setInspectedPdfReferencePaths(inspection.pdfPaths);
      if (inspection.filePaths.length === 0) {
        return;
      }
      const filePaths = new Set(inspection.filePaths);
      setSkillTokens((current) => {
        let changed = false;
        const next = current.map((token) => {
          if (
            token.kind !== "directory"
            || !token.path
            || !filePaths.has(token.path)
          ) {
            return token;
          }
          changed = true;
          return { ...token, kind: "file" as const };
        });
        return changed ? next : current;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    explicitReferencePathsKey,
    explicitReferenceTokenKey,
    inspectExplicitReferencePaths,
    referenceInspector,
  ]);
  const pdfReferencePathsRef = useRef(pdfReferencePaths);
  pdfReferencePathsRef.current = pdfReferencePaths;
  const pdfReferencePathSetRef = useRef(new Set<string>());
  pdfReferencePathSetRef.current = new Set(pdfReferencePaths);
  const pdfPreviewReferences = useMemo(
    () =>
      listComposerPdfReferences({
        fileAttachments,
        pdfPaths: pdfReferencePaths,
        skillTokens: [...skillTokens, ...canonicalReferenceTokens],
      }),
    [canonicalReferenceTokens, fileAttachments, pdfReferencePaths, skillTokens],
  );
  const pdfPreviewPathsKey = pdfPreviewReferences
    .map((reference) => reference.path)
    .join("\u0000");
  const pdfPreviewHydrationKey = useMemo(
    () =>
      [
        composerScopeKey,
        ...fileAttachments.map((attachment) =>
          [attachment.id, attachment.label, attachment.path].join("\u0001"),
        ),
        ...skillTokens
          .filter(
            (token) => token.kind === "file" || token.kind === "directory",
          )
          .map((token) =>
            [token.id, token.index, token.kind, token.path ?? ""].join("\u0001"),
          ),
      ]
        .sort()
        .join("\u0000"),
    [composerScopeKey, fileAttachments, skillTokens],
  );
  const updateComposerPdfPreviewState = useCallback(
    (path: string, state: ComposerPdfPreviewState | undefined): void => {
      const next = new Map(composerPdfPreviewStatesRef.current);
      if (state) {
        next.set(path, state);
      } else {
        next.delete(path);
      }
      composerPdfPreviewStatesRef.current = next;
      setComposerPdfPreviewStates(next);
    },
    [],
  );
  const requestComposerPdfPreview = useCallback(
    async (path: string): Promise<void> => {
      if (!pdfReferencePathSetRef.current.has(path)) {
        return;
      }

      const current = composerPdfPreviewStatesRef.current.get(path);
      if (
        current?.status === "loading"
        || (current?.status === "ready" && current.refreshing)
      ) {
        return;
      }

      const requestId =
        (composerPdfPreviewRequestIdsRef.current.get(path) ?? 0) + 1;
      composerPdfPreviewRequestIdsRef.current.set(path, requestId);
      updateComposerPdfPreviewState(
        path,
        current?.status === "ready"
          ? { ...current, refreshing: true }
          : { status: "loading" },
      );

      const renderer = desktopApiRef.current?.renderComposerPdfPreview;
      if (!renderer) {
        updateComposerPdfPreviewState(path, {
          message: "Preview unavailable",
          status: "error",
        });
        return;
      }

      try {
        const response = await renderer({
          ...(current?.status === "ready"
            ? { knownFileIdentity: current.preview.fileIdentity }
            : {}),
          path,
        });
        if (
          composerPdfPreviewRequestIdsRef.current.get(path) !== requestId
          || !pdfReferencePathSetRef.current.has(path)
        ) {
          return;
        }

        if (response.unchanged) {
          if (current?.status === "ready") {
            updateComposerPdfPreviewState(path, {
              ...current,
              refreshing: false,
            });
          } else {
            updateComposerPdfPreviewState(path, {
              message: "Preview unavailable",
              status: "error",
            });
          }
          return;
        }

        updateComposerPdfPreviewState(path, {
          preview: response,
          refreshing: false,
          status: "ready",
        });
      } catch {
        if (
          composerPdfPreviewRequestIdsRef.current.get(path) === requestId
          && pdfReferencePathSetRef.current.has(path)
        ) {
          updateComposerPdfPreviewState(path, {
            message: "Preview unavailable",
            status: "error",
          });
        }
      }
    },
    [updateComposerPdfPreviewState],
  );
  useEffect(() => {
    const allowedPaths = new Set(pdfReferencePaths);
    const current = composerPdfPreviewStatesRef.current;
    const next = new Map(
      [...current].filter(([path]) => allowedPaths.has(path)),
    );
    if (next.size !== current.size) {
      composerPdfPreviewStatesRef.current = next;
      setComposerPdfPreviewStates(next);
    }
  }, [pdfPreviewPathsKey, pdfReferencePaths]);
  // A PDF drops out of the gallery when its preview stops being ready — the
  // path left the strip (its state is pruned above) or a refresh failed. The
  // key must go with it: the preview can become ready again (the path is
  // re-referenced, or Retry succeeds), and a key still pointing at it would
  // reopen the lightbox on its own. Image keys carry a per-paste id and never
  // return.
  useEffect(() => {
    setExpandedStripItemKey((key) =>
      key?.startsWith("pdf:")
      && composerPdfPreviewStates.get(key.slice("pdf:".length))?.status !== "ready"
        ? undefined
        : key,
    );
  }, [composerPdfPreviewStates]);
  useEffect(() => {
    if (props.pdfAnalysisEnabled === false || pdfPreviewPathsKey.length === 0) {
      return;
    }

    let cancelled = false;
    void (async () => {
      for (const path of pdfReferencePathsRef.current) {
        if (cancelled) {
          return;
        }
        await requestComposerPdfPreview(path);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    pdfPreviewHydrationKey,
    pdfPreviewPathsKey,
    props.pdfAnalysisEnabled,
    requestComposerPdfPreview,
  ]);
  useEffect(() => {
    if (props.pdfAnalysisEnabled === false || pdfPreviewPathsKey.length === 0) {
      return;
    }

    // A PDF can change in another app while PwrAgent is unfocused. Main compares
    // the opaque file identity before retaining this renderer-only raster.
    const revalidate = (): void => {
      void (async () => {
        for (const path of pdfReferencePathsRef.current) {
          await requestComposerPdfPreview(path);
        }
      })();
    };
    window.addEventListener("focus", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
    };
  }, [pdfPreviewPathsKey, props.pdfAnalysisEnabled, requestComposerPdfPreview]);
  const hasComposerContent =
    draft.trim().length > 0 || skillTokens.length > 0;
  const queuedTurn = queuedTurns[0];
  const nextReleasableQueuedTurn = getNextReleasableQueuedTurn(queuedTurns);
  const ownerCanMoveQueuedTurns = queuedTurnOwnerCanMove(props.desktopApi, props.thread);
  // The composer renders on every keystroke; the rows change with the queue.
  const queuedReorderRows = useMemo(
    () => queuedTurns.map((queued): QueuedReorderRow => ({
      id: queued.id,
      title: queued.title ?? formatQueuedMessagePreviewPlainText(formatDraftPreview(queued), threadLinks),
      group: queuedReorderGroup(queued, scheduleNow, ownerCanMoveQueuedTurns),
      ...(queued.paused ? { paused: true } : {}),
    })),
    [queuedTurns, scheduleNow, ownerCanMoveQueuedTurns, threadLinks],
  );
  const queuedReorder = useQueuedRowReorder({
    rows: queuedReorderRows,
    onMove: (id, toIndex) =>
      moveQueuedTurn(id, queuedMoveAnchor(queuedReorderRows.map((row) => row.id), id, toIndex)),
  });
  const queuedBandHasMovableRow = queuedTurns.some((queued) =>
    queuedReorder.canMove(queued.id)
  );
  const ownerCanPauseQueuedTurns = queuedTurnOwnerCanPause(props.desktopApi, props.thread);
  // Retry answers the row the queue would send next, which can sit behind
  // paused rows.
  const firstWaitingQueuedIndex = queuedTurns.findIndex((queued) => !queued.paused);
  const firstWaitingOwnerQueuedIndex = queuedTurns.findIndex((queued) =>
    queued.queueEntryId && !queued.reviewCommand && !queued.paused
  );
  const futureScheduledDraftSendAt = getFutureScheduledSendAt(
    scheduledDraftSendAt,
    scheduleNow,
  );
  launchpadUpdateRef.current = props.onUpdateLaunchpad;
  latestDraftSnapshotRef.current = {
    scopeKey: composerScopeKey,
    snapshot: {
      draft,
      editorDocument,
      imageAttachments,
      fileAttachments,
      skillTokens,
      ...(rewoundPromptScope === composerScopeKey ? { rewoundPrompt: true } : {}),
    },
  };
  const setComposerDraftFromCanonical = (nextDraft: string): void => {
    deletedSkillTokenHistoryRef.current = [];
    setEditorDocument(undefined);
    const hydrated = hydrateComposerDraft(
      nextDraft,
      props.skills,
      threadLinks,
      pullRequestLinks,
    );
    setDraft(hydrated.draft);
    setSkillTokens(hydrated.skillTokens);
  };
  const appliedReplySubmissionId = useRef<number | undefined>(undefined);
  const clearComposerDraft = (): void => {
    deletedSkillTokenHistoryRef.current = [];
    setEditorDocument(undefined);
    setDraft("");
    setSkillTokens([]);
    setRewoundPromptScope(undefined);
    rewoundPromptShownRef.current = false;
  };
  const createEmptyComposerDraftSnapshot = (): ComposerDraftSnapshot => ({
    draft: "",
    editorDocument: undefined,
    imageAttachments: [],
    fileAttachments: [],
    skillTokens: [],
  });
  const hasComposerDraftSnapshotContent = (
    snapshot: ComposerDraftSnapshot,
  ): boolean =>
    Boolean(
      snapshot.draft.trim()
      || snapshot.skillTokens.length > 0
      || snapshot.imageAttachments.length > 0
      || (snapshot.fileAttachments?.length ?? 0) > 0,
    );
  /**
   * `owner` is the destination launchpad's owner. Undefined means this
   * window's own owner, as for a Composer whose launchpad names none.
   */
  const prepareDraftRetarget = (
    directoryKey: string,
    owner: FederationTarget | undefined,
  ): void => {
    const targetScopeKey = buildLaunchpadComposerScopeKey(directoryKey, owner);
    const latest = latestDraftSnapshotRef.current;
    if (
      latest.scopeKey === targetScopeKey
      || !latest.scopeKey.startsWith("launchpad:")
      || !hasComposerDraftSnapshotContent(latest.snapshot)
    ) {
      pendingDraftRetargetRef.current = undefined;
      return;
    }

    pendingDraftRetargetRef.current = {
      snapshot: latest.snapshot,
      sourceScopeKey: latest.scopeKey,
      targetScopeKey,
    };
  };
  const resetComposerDraftAndState = (
    scopeKey: string,
  ): void => {
    clearComposerDraftSnapshot(scopeKey);
    latestDraftSnapshotRef.current = {
      scopeKey,
      snapshot: createEmptyComposerDraftSnapshot(),
    };
    clearComposerDraft();
    setImageAttachments([]);
    setFileAttachments([]);
  };
  const beginLaunchpadSubmission = (scopeKey: string): ComposerDraftSnapshot => {
    const submitted = latestDraftSnapshotRef.current.snapshot;
    getLaunchpadComposerDestination(draftStore, scopeKey).submitting = true;
    resetComposerDraftAndState(scopeKey);
    requestAnimationFrame(() => inputRef.current?.focus());
    return submitted;
  };
  const hasLiveComposerContent = (): boolean => {
    const latest = latestDraftSnapshotRef.current;
    return Boolean(
      (inputRef.current?.value ?? latest.snapshot.draft).trim() ||
        (inputRef.current?.skillTokenCount ??
          latest.snapshot.skillTokens.length) > 0 ||
        latest.snapshot.imageAttachments.length > 0 ||
        (latest.snapshot.fileAttachments?.length ?? 0) > 0,
    );
  };
  const updateVisibleDraft = (
    nextDraft: string,
    nextSkillTokens?: ComposerSkillToken[],
  ): void => {
    if (!recoveringDraftRef.current) {
      recoveryCycleRef.current = undefined;
    }
    deletedSkillTokenHistoryRef.current = [];
    setEditorDocument(undefined);
    if (nextSkillTokens) {
      setSkillTokens(nextSkillTokens);
    } else {
      setSkillTokens((current) =>
        adjustSkillTokenIndexesForTextChange({
          currentDraft: draft,
          nextDraft,
          skillTokens: current,
        })
      );
    }
    setDraft(nextDraft);
  };
  const saveComposerDraftSnapshot = (
    scopeKey: string,
    state: ComposerDraftSnapshot,
  ): void => {
    if (!isDraftStoreScope(scopeKey)) {
      return;
    }

    // Shared with the store's draft-presence tracking, so "the composer is
    // empty" and "this thread has no draft" can never diverge.
    const current = reconcileComposerTokenMiserSend(draftStore.get(scopeKey), state);
    if (!hasComposerDraftContent(current)) {
      const previous = latestDraftSnapshotRef.current;
      if (
        previous.scopeKey === scopeKey &&
        hasComposerDraftContent(previous.snapshot)
      ) {
        recordComposerDraftHistory(scopeKey, previous.snapshot, "abandoned");
      }
      draftStore.delete(scopeKey);
      return;
    }

    draftStore.set(scopeKey, state);
  };
  const requestOwner = (target: FederationTarget | undefined): string | undefined =>
    target?.scope === "remote" ? target.instanceId : undefined;
  const composerRequestOwner = requestOwner(props.thread?.federation?.ref.target ?? readRendererFederationTarget());
  useEffect(() => {
    const submission = props.replySubmission;
    if (!submission || appliedReplySubmissionId.current === submission.id) {
      return;
    }
    if (
      submission.threadId !== props.thread?.id
      || submission.backend !== props.thread?.source
      || requestOwner(submission.federationTarget ?? readRendererFederationTarget()) !== composerRequestOwner
    ) {
      appliedReplySubmissionId.current = submission.id;
      props.onReplySubmissionSettled?.(submission.id, false);
      return;
    }
    // Transcript questions can render before thread configuration and queue
    // readiness enable the composer. Keep the submitted answer pending until
    // that gate opens instead of consuming its id and rejecting it silently.
    if (props.disabled) return;
    appliedReplySubmissionId.current = submission.id;
    props.onReplySubmissionTaken?.(submission.id);
    void submitReplyText(
      submission.text,
      submission.busyBehavior,
      submission.reviewFix,
      submission.collaborationMode,
    )
      .catch(() => false)
      .then((accepted) => props.onReplySubmissionSettled?.(submission.id, accepted));
    // submitReplyText is recreated each render; the id guard sends once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.replySubmission, props.disabled, props.thread?.id, props.thread?.source, composerRequestOwner]);
  // A request can arrive before the selected thread's editor is ready, so it
  // waits for readiness and the editor's scope transition to commit. It yields
  // when focus has moved on from the row, so a slow load never pulls the
  // operator out of a field they went to since.
  const handledFocusRequestIdRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const request = props.focusRequest;
    if (
      !request
      || handledFocusRequestIdRef.current === request.id
      || !props.thread
      || threadSummaryIdentityKey(props.thread) !== request.threadKey
      // Escape targets the editor. It can accept draft edits while sending is disabled.
      || (props.disabled && request.trigger !== "sidebar-escape")
      || editorScope.scopeKey !== composerScopeKey
      || !inputRef.current
    ) {
      return;
    }
    handledFocusRequestIdRef.current = request.id;
    if (document.activeElement === request.origin) {
      inputRef.current.focus({ synchronous: true });
    }
    props.onFocusRequestHandled?.(request.id);
  }, [props.focusRequest, props.onFocusRequestHandled, props.thread, props.disabled, editorScope.scopeKey, composerScopeKey]);
  const handledInsertRequestIdRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    const request = props.composerInsertRequest;
    if (
      !request
      || handledInsertRequestIdRef.current === request.id
      || !props.thread
      || threadSummaryIdentityKey(props.thread) !== request.threadKey
      || props.disabled
      || editorScope.scopeKey !== composerScopeKey
    ) {
      return;
    }
    handledInsertRequestIdRef.current = request.id;
    const current = canonicalDraft.replace(/\s+$/, "");
    const nextDraft = current ? `${current}\n${request.text}` : request.text;
    const hydrated = hydrateComposerDraft(
      nextDraft,
      props.skills,
      threadLinks,
      pullRequestLinks,
    );
    // The editor replays its current content once before it takes the new
    // value; the guard drops that stale replay, as for a draft restore.
    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: hydrated.draft,
      expectedSkillTokensSignature: getComposerSkillTokensSignature(hydrated.skillTokens),
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    setComposerDraftFromCanonical(nextDraft);
    props.onComposerInsertRequestHandled?.(request.id);
    requestAnimationFrame(() => inputRef.current?.focus());
    // The helpers are recreated each render; the id guard applies once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.composerInsertRequest, props.thread, props.disabled, editorScope.scopeKey, composerScopeKey]);
  const appliedReviewRequestId = useRef<number | undefined>(undefined);
  useEffect(() => {
    const request = props.reviewRequest;
    if (!request || appliedReviewRequestId.current === request.id) {
      return;
    }
    if (
      request.threadId !== props.thread?.id
      || request.backend !== props.thread?.source
      || requestOwner(request.federationTarget ?? readRendererFederationTarget()) !== composerRequestOwner
    ) {
      appliedReviewRequestId.current = request.id;
      props.onReviewRequestHandled?.(request.id);
      return;
    }
    if (props.disabled) return;
    appliedReviewRequestId.current = request.id;
    props.onReviewRequestHandled?.(request.id);
    if (reviewConfig) {
      setReviewConfig((current) => current
        ? withRequestedReviewPullRequest({ ...current, ...reviewRequestFields(request) }, request.pullRequest)
        : current);
      if (request.todo) setReviewPanelArrival((current) => current + 1);
      inputRef.current?.focus();
      return;
    }
    // A draft in progress is parked in the recovery journal, where ArrowUp
    // brings it back, rather than overwritten by the review command.
    abandonComposerDraftSnapshot(composerScopeKey);
    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: "/review",
      expectedSkillTokensSignature: getComposerSkillTokensSignature([]),
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    enterReviewComposer(request);
    requestAnimationFrame(() => inputRef.current?.focus());
    // The helpers are recreated each render; the id guard opens once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.reviewRequest, props.onReviewRequestHandled, props.disabled, props.thread?.id, props.thread?.source, composerRequestOwner]);
  const appliedDraftRestoreId = useRef<number | undefined>(undefined);
  const composerHasContent = draft.trim().length > 0 || imageAttachments.length > 0;
  useEffect(() => {
    if (rewoundPromptScope === undefined) return;
    if (rewoundPromptScope !== composerScopeKey) {
      setRewoundPromptScope(undefined);
    } else if (composerHasContent) {
      rewoundPromptShownRef.current = true;
    } else if (rewoundPromptShownRef.current) {
      setRewoundPromptScope(undefined);
    }
  }, [composerHasContent, composerScopeKey, rewoundPromptScope]);
  useEffect(() => {
    const restore = props.draftRestore;
    if (!restore || appliedDraftRestoreId.current === restore.id) {
      return;
    }
    if (
      restore.threadId !== props.thread?.id
      || restore.backend !== props.thread?.source
      || requestOwner(restore.federationTarget ?? readRendererFederationTarget()) !== composerRequestOwner
    ) {
      appliedDraftRestoreId.current = restore.id;
      return;
    }
    if (props.disabled) return;
    appliedDraftRestoreId.current = restore.id;
    props.onDraftRestoreHandled?.(restore.id);
    if (restore.kind === "rewound-prompt-undone") {
      // The prompt is back in the transcript; sending this copy would send
      // it twice. Only a composer still marked with the chip holds it.
      if (rewoundPromptScope !== composerScopeKey) return;
      abandonComposerDraftSnapshot(composerScopeKey);
      pendingProgrammaticComposerChangeRef.current = {
        expectedDraft: "",
        expectedSkillTokensSignature: getComposerSkillTokensSignature([]),
        staleDraft: draft,
        staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
      };
      setComposerDraftFromCanonical("");
      setImageAttachments([]);
      setRewoundPromptScope(undefined);
      return;
    }
    // A draft in progress is parked in the recovery journal, where ArrowUp
    // brings it back, rather than overwritten by the restored prompt.
    abandonComposerDraftSnapshot(composerScopeKey);
    const hydrated = hydrateComposerDraft(
      restore.text,
      props.skills,
      threadLinks,
      pullRequestLinks,
    );
    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: hydrated.draft,
      expectedSkillTokensSignature: getComposerSkillTokensSignature(hydrated.skillTokens),
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    setComposerDraftFromCanonical(restore.text);
    setImageAttachments(restore.imageAttachments ?? []);
    rewoundPromptShownRef.current = false;
    setRewoundPromptScope(restore.kind === "rewound-prompt" ? composerScopeKey : undefined);
    requestAnimationFrame(() => inputRef.current?.focus());
    // The helpers are recreated each render; the id guard applies once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.draftRestore, props.onDraftRestoreHandled, props.disabled, props.thread?.id, props.thread?.source, composerRequestOwner]);
  const clearComposerDraftSnapshot = (scopeKey: string): void => {
    if (isDraftStoreScope(scopeKey)) {
      draftStore.delete(scopeKey);
    }
  };
  const recordComposerDraftHistory = (
    scopeKey: string,
    state: ComposerDraftSnapshot,
    status: "sent" | "abandoned",
    sentText?: string,
  ): void => {
    if (!isDraftStoreScope(scopeKey)) {
      return;
    }
    if (sentText === undefined) {
      draftStore.recordHistory?.(scopeKey, state, status);
    } else {
      draftStore.recordHistory?.(scopeKey, state, status, sentText);
    }
  };
  /**
   * Discard the draft for `scopeKey` without destroying it: park whatever the
   * user composed in the recovery journal as "abandoned" (so ArrowUp can bring
   * it straight back), then reset the store AND the live component state.
   * Cancelling a launchpad should empty the composer, not lose the message.
   *
   * The record check mirrors the abandon path in `saveComposerDraftSnapshot` —
   * the live snapshot is re-stamped on every render, so it is current at click
   * time. It reuses the same `resetComposerDraftAndState` the submit path calls,
   * so a cancelled draft can't linger in local React state and get re-persisted
   * into the next scope if this Composer instance is ever reused rather than
   * remounted.
   */
  const abandonComposerDraftSnapshot = (scopeKey: string): void => {
    const latest = latestDraftSnapshotRef.current;
    if (
      latest.scopeKey === scopeKey
      && hasComposerDraftSnapshotContent(latest.snapshot)
    ) {
      recordComposerDraftHistory(scopeKey, latest.snapshot, "abandoned");
    }
    resetComposerDraftAndState(scopeKey);
  };
  const getComposerDraftSnapshotSignature = (
    snapshot: ComposerDraftSnapshot,
  ): string =>
    JSON.stringify({
      draft: snapshot.draft,
      editorDocument: snapshot.editorDocument,
      imageAttachments: snapshot.imageAttachments.map((attachment) => ({
        id: attachment.id,
        name: attachment.name,
        size: attachment.size,
        type: attachment.type,
        url: attachment.url,
      })),
      fileAttachments: (snapshot.fileAttachments ?? []).map((attachment) => ({
        label: attachment.label,
        path: attachment.path,
      })),
      skillTokens: snapshot.skillTokens.map((token) => ({
        index: token.index,
        kind: token.kind,
        name: token.name,
        path: token.path,
      })),
    });
  const dedupeComposerDraftSnapshots = (
    snapshots: ComposerDraftSnapshot[],
  ): ComposerDraftSnapshot[] => {
    const seen = new Set<string>();
    return snapshots.filter((snapshot) => {
      const signature = getComposerDraftSnapshotSignature(snapshot);
      if (seen.has(signature)) {
        return false;
      }
      seen.add(signature);
      return true;
    });
  };
  const applyRecoveredComposerDraft = (
    snapshot: ComposerDraftSnapshot,
  ): void => {
    recoveringDraftRef.current = true;
    deletedSkillTokenHistoryRef.current = [];
    flushSync(() => {
      setDraft(snapshot.draft);
      setEditorDocument(snapshot.editorDocument);
      setImageAttachments(snapshot.imageAttachments);
      setFileAttachments(snapshot.fileAttachments ?? []);
      setSkillTokens(snapshot.skillTokens);
      setRewoundPromptScope(snapshot.rewoundPrompt ? composerScopeKey : undefined);
      rewoundPromptShownRef.current = Boolean(snapshot.rewoundPrompt);
      setComposerSelectionRequest({
        id: `recovery:${++composerSelectionRequestSequenceRef.current}`,
        index: 0,
      });
    });
    saveComposerDraftSnapshot(composerScopeKey, snapshot);
    setSendError(undefined);
    focusOnNextFrameIfUnmoved(
      () => {
        inputRef.current?.focus({ synchronous: true });
        inputRef.current?.setSelectionRange(0, 0);
        requestAnimationFrame(() => {
          inputRef.current?.setSelectionRange(0, 0);
        });
      },
      {
        beforeFocus: () => {
          recoveringDraftRef.current = false;
        },
      },
    );
  };
  const hasNewLiveComposerContentSinceSubmittedClear = (
    submittedSnapshot: ComposerDraftSnapshot,
  ): boolean => {
    const latest = latestDraftSnapshotRef.current;
    const latestSnapshot =
      latest.scopeKey === composerScopeKey
        ? latest.snapshot
        : createEmptyComposerDraftSnapshot();
    const liveDraft = inputRef.current?.value ?? latestSnapshot.draft;
    const liveSkillTokenCount =
      inputRef.current?.skillTokenCount ?? latestSnapshot.skillTokens.length;
    const latestSnapshotIsCleared =
      !latestSnapshot.draft.trim() &&
      latestSnapshot.skillTokens.length === 0 &&
      latestSnapshot.imageAttachments.length === 0 &&
      (latestSnapshot.fileAttachments?.length ?? 0) === 0;

    if (
      latestSnapshotIsCleared &&
      liveDraft === submittedSnapshot.draft &&
      liveSkillTokenCount === submittedSnapshot.skillTokens.length
    ) {
      return false;
    }

    return Boolean(
      liveDraft.trim() ||
        liveSkillTokenCount > 0 ||
        latestSnapshot.imageAttachments.length > 0 ||
        (latestSnapshot.fileAttachments?.length ?? 0) > 0,
    );
  };
  const recoverSubmittedComposerDraft = (
    snapshot: ComposerDraftSnapshot,
  ): boolean => {
    if (hasNewLiveComposerContentSinceSubmittedClear(snapshot)) {
      recordComposerDraftHistory(composerScopeKey, snapshot, "abandoned");
      return false;
    }

    applyRecoveredComposerDraft(snapshot);
    return true;
  };
  const composerMountedRef = useRef(false);
  useLayoutEffect(() => {
    composerMountedRef.current = true;
    return () => { composerMountedRef.current = false; };
  }, []);
  const isLiveComposerScope = (scopeKey: string): boolean =>
    composerMountedRef.current
    && activeComposerScopeKeyRef.current === scopeKey
    && latestDraftSnapshotRef.current.scopeKey === scopeKey;
  const restoreSubmittedComposerDraftInScope = (
    scopeKey: string,
    snapshot: ComposerDraftSnapshot,
  ): boolean => {
    if (getEditableLaunchpadDirectoryKey(scopeKey)) {
      getLaunchpadComposerDestination(draftStore, scopeKey).submitting = false;
    }
    if (isLiveComposerScope(scopeKey)) {
      return recoverSubmittedComposerDraft(snapshot);
    }

    const current = draftStore.get(scopeKey);
    if (current && hasComposerDraftSnapshotContent(current)) {
      draftStore.pushDraft(scopeKey, snapshot);
      return false;
    }
    saveComposerDraftSnapshot(scopeKey, snapshot);
    return true;
  };
  const restoreFailedLaunchpadDraft = (error: unknown, source: string, snapshot: ComposerDraftSnapshot): void => {
    if (error instanceof LaunchpadFirstTurnError) {
      // The submitting editor may have unmounted. Recover into the created
      // thread and let its current editor pick up a newly restored draft.
      const target = error.composerScopeKey;
      if (hasComposerDraftContent(draftStore.get(target))) {
        draftStore.pushDraft(target, snapshot);
      } else {
        draftStore.set(target, snapshot);
        notifyLaunchpadDraftHandoff(draftStore, target);
      }
    } else if (hasComposerDraftContent(draftStore.get(source))) {
      getLaunchpadComposerDestination(draftStore, source).submitting = false;
      draftStore.pushDraft(source, snapshot);
    } else if (restoreSubmittedComposerDraftInScope(source, snapshot)) {
      notifyLaunchpadDraftHandoff(draftStore, source);
    }
  };
  const clearRecoveredComposerDraft = (): void => {
    recoveryCycleRef.current = undefined;
    recoveringDraftRef.current = true;
    deletedSkillTokenHistoryRef.current = [];
    clearComposerDraftSnapshot(composerScopeKey);
    flushSync(() => {
      setDraft("");
      setEditorDocument(undefined);
      setImageAttachments([]);
      setFileAttachments([]);
      setSkillTokens([]);
      setComposerSelectionRequest({
        id: `recovery:${++composerSelectionRequestSequenceRef.current}`,
        index: 0,
      });
    });
    setSendError(undefined);
    focusOnNextFrameIfUnmoved(
      () => {
        inputRef.current?.focus({ synchronous: true });
        inputRef.current?.setSelectionRange(0, 0);
        requestAnimationFrame(() => {
          inputRef.current?.setSelectionRange(0, 0);
        });
      },
      {
        beforeFocus: () => {
          recoveringDraftRef.current = false;
        },
      },
    );
  };
  const isRecoveryLookupCurrent = (
    request: RecoveryLookupRequest,
  ): boolean =>
    composerMountedRef.current &&
    recoveryLookupSequenceRef.current === request.lookupId &&
    recoveryEligibilityVersionRef.current === request.version &&
    activeComposerScopeKeyRef.current === request.scopeKey &&
    latestDraftSnapshotRef.current.scopeKey === request.scopeKey &&
    !hasLiveComposerContent();
  const getOrCreateRecoveryCycle = async (
    request?: RecoveryLookupRequest,
  ): Promise<
    NonNullable<typeof recoveryCycleRef.current> | undefined
  > => {
    let cycle = recoveryCycleRef.current;
    if (!cycle || cycle.scopeKey !== composerScopeKey) {
      const historyLimit = 20;
      const directoryKey = props.launchpad?.directoryKey;
      const launchpadDirectoryKey = composerScopeKey === `launchpad:${directoryKey}` ? directoryKey : undefined;
      const response = await draftStore.listRecoveryCandidates?.({
        includeSent: true,
        includeUnsent: false,
        ...(launchpadDirectoryKey ? { directoryKey: launchpadDirectoryKey, includeLiveDraftAliases: true } : {}),
        limit: historyLimit,
        scopeKey: composerScopeKey,
      })
        .catch((error) => {
          console.warn("Failed to list composer draft recovery candidates", error);
          return [];
        });
      if (request && !isRecoveryLookupCurrent(request)) {
        return undefined;
      }
      const liveAlias = response?.find((candidate) => candidate.status === "unsent"
        && candidate.journalId === undefined && candidate.scopeKey !== composerScopeKey);
      if (launchpadDirectoryKey && liveAlias) {
        applyRecoveredComposerDraft(snapshotFromDraftRecord(liveAlias, true));
        return undefined;
      }
      const uniqueCandidates = dedupeComposerDraftSnapshots(buildComposerPromptRecall(
        response ?? [], props.readTranscriptEntries?.() ?? [], composerScopeKey,
        composerRequestOwner === undefined, historyLimit,
      )).slice(0, historyLimit);
      if (uniqueCandidates.length === 0) {
        return;
      }
      cycle = {
        activeIndex: undefined,
        candidates: uniqueCandidates,
        scopeKey: composerScopeKey,
      };
    }

    return cycle;
  };
  const recoverPreviousComposerDraft = async (): Promise<void> => {
    const existingCycle = recoveryCycleRef.current;
    const lookupRequest =
      !existingCycle || existingCycle.scopeKey !== composerScopeKey
        ? {
            lookupId: ++recoveryLookupSequenceRef.current,
            scopeKey: composerScopeKey,
            version: recoveryEligibilityVersionRef.current,
          }
        : undefined;
    const cycle = await getOrCreateRecoveryCycle(lookupRequest);
    if (!cycle) {
      return;
    }
    if (lookupRequest && !isRecoveryLookupCurrent(lookupRequest)) {
      return;
    }

    const activeIndex = cycle.activeIndex ?? -1;
    const nextIndex = activeIndex + 1;
    if (nextIndex >= cycle.candidates.length) return;
    const candidate = cycle.candidates[nextIndex];
    recoveryCycleRef.current = {
      ...cycle,
      activeIndex: nextIndex,
    };
    applyRecoveredComposerDraft(candidate);
  };
  const recoverNextComposerDraft = (): void => {
    const cycle = recoveryCycleRef.current;
    if (!cycle || cycle.scopeKey !== composerScopeKey) {
      return;
    }

    const activeIndex = cycle.activeIndex ?? 0;
    const nextIndex = activeIndex - 1;
    if (nextIndex < 0) {
      clearRecoveredComposerDraft();
      return;
    }

    recoveryCycleRef.current = {
      ...cycle,
      activeIndex: nextIndex,
    };
    applyRecoveredComposerDraft(cycle.candidates[nextIndex]);
  };
  const isQueuedTurnStoreScope = (scopeKey: string): boolean =>
    scopeKey.startsWith("thread:") || scopeKey.startsWith("launchpad:");
  const savePendingSteerSnapshot = (
    scopeKey: string,
    state?: ComposerPendingSteerSnapshot,
  ): void => {
    if (!isQueuedTurnStoreScope(scopeKey)) {
      return;
    }

    if (
      !state ||
      (!state.text.trim() &&
        state.imageAttachments.length === 0 &&
        state.fileAttachments.length === 0)
    ) {
      draftStore.deletePendingSteer(scopeKey);
      return;
    }

    draftStore.setPendingSteer(scopeKey, state);
  };
  const saveQueuedTurnSnapshots = (
    scopeKey: string,
    state: ComposerQueuedTurnSnapshot[],
  ): void => {
    if (!isQueuedTurnStoreScope(scopeKey)) {
      return;
    }

    const snapshots = state.filter(
      (entry) =>
        entry.reviewCommand ||
        entry.text.trim() ||
        entry.imageAttachments.length > 0 ||
        entry.fileAttachments.length > 0 ||
        entry.input?.length,
    );

    if (snapshots.length === 0) {
      draftStore.deleteQueuedTurn(scopeKey);
      return;
    }

    draftStore.setQueuedTurns(scopeKey, snapshots);
  };
  const enqueueQueuedTurn = (nextQueuedTurn: QueuedTurnDraft): void => {
    setQueuedTurnsState((current) => {
      const nextQueuedTurns = [...current, nextQueuedTurn];
      saveQueuedTurnSnapshots(composerScopeKey, nextQueuedTurns);
      return nextQueuedTurns;
    });
  };
  const enqueueQueuedTurnInScope = (
    scopeKey: string,
    nextQueuedTurn: QueuedTurnDraft,
  ): void => {
    const current = draftStore.getQueuedTurns(scopeKey);
    const nextQueuedTurns = [...current, nextQueuedTurn];
    saveQueuedTurnSnapshots(scopeKey, nextQueuedTurns);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setQueuedTurnsState(nextQueuedTurns);
    }
  };
  const upsertScheduledProjectionInScope = (
    scopeKey: string,
    projection: QueuedTurnDraft,
    options?: { atHead?: boolean },
  ): void => {
    const current = draftStore.getQueuedTurns(scopeKey);
    const matchingIndex = current.findIndex(
      (candidate) =>
        candidate.scheduledActionId === projection.scheduledActionId,
    );
    const withoutProjection = current.filter(
      (candidate) =>
        candidate.scheduledActionId !== projection.scheduledActionId,
    );
    const insertionIndex = options?.atHead
      ? 0
      : matchingIndex >= 0
        ? matchingIndex
        : withoutProjection.length;
    const nextQueuedTurns = [
      ...withoutProjection.slice(0, insertionIndex),
      projection,
      ...withoutProjection.slice(insertionIndex),
    ];
    saveQueuedTurnSnapshots(scopeKey, nextQueuedTurns);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setQueuedTurnsState(nextQueuedTurns);
    }
  };
  const upsertBackendQueueProjectionInScope = (
    scopeKey: string,
    projection: QueuedTurnDraft,
  ): void => {
    const current = draftStore.getQueuedTurns(scopeKey);
    const nextQueuedTurns = [
      projection,
      ...current.filter(
        (candidate) => candidate.queueEntryId !== projection.queueEntryId,
      ),
    ];
    saveQueuedTurnSnapshots(scopeKey, nextQueuedTurns);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setQueuedTurnsState(nextQueuedTurns);
    }
  };
  const removeQueuedTurnAt = (index: number): void => {
    setQueuedTurnsState((current) => {
      const nextQueuedTurns = current.filter((_, candidateIndex) => {
        return candidateIndex !== index;
      });
      saveQueuedTurnSnapshots(composerScopeKey, nextQueuedTurns);
      return nextQueuedTurns;
    });
  };
  const removeQueuedTurn = (queued: QueuedTurnDraft): void => {
    setQueuedTurnsState((current) => {
      const nextQueuedTurns = current.filter((candidate) => {
        return candidate.id !== queued.id;
      });
      if (nextQueuedTurns.length === current.length) {
        return current;
      }
      saveQueuedTurnSnapshots(composerScopeKey, nextQueuedTurns);
      return nextQueuedTurns;
    });
  };
  const updateQueuedTurnInScope = (
    scopeKey: string,
    queued: QueuedTurnDraft,
    update: (current: QueuedTurnDraft) => QueuedTurnDraft,
  ): void => {
    const current = draftStore.getQueuedTurns(scopeKey);
    const nextQueuedTurns = current.map((candidate) =>
      candidate.id === queued.id ? update(candidate) : candidate
    );
    saveQueuedTurnSnapshots(scopeKey, nextQueuedTurns);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setQueuedTurnsState(nextQueuedTurns);
    }
  };
  const removeQueuedTurnInScope = (
    scopeKey: string,
    queued: QueuedTurnDraft,
  ): void => {
    const current = draftStore.getQueuedTurns(scopeKey);
    const nextQueuedTurns = current.filter(
      (candidate) => candidate.id !== queued.id,
    );
    saveQueuedTurnSnapshots(scopeKey, nextQueuedTurns);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setQueuedTurnsState(nextQueuedTurns);
    }
  };
  /**
   * Moves the active scope's row `id` in front of row `beforeId` (to the end
   * without one). A row the owner's FIFO dispatches moves there as well. The
   * band shows the new order at once and `pendingMove` holds it there until
   * the owner answers; a refusal puts the owner's order back.
   */
  const moveQueuedTurn = (id: string, beforeId: string | undefined): void => {
    const scopeKey = composerScopeKey;
    const plan = planQueuedTurnMove(
      isQueuedTurnStoreScope(scopeKey)
        ? draftStore.getQueuedTurns(scopeKey)
        : queuedTurns,
      id,
      beforeId,
    );
    if (!plan) return;
    saveQueuedTurnSnapshots(scopeKey, plan.next);
    setQueuedTurnsState(plan.next);
    setSendError(undefined);
    if (!plan.queueEntryId) return;
    const federationTarget =
      props.thread?.federation?.ref.target
      ?? readRendererFederationTarget();
    void requestOwnerQueuedTurnMove({
      desktopApi: props.desktopApi,
      federationTarget,
      queueEntryId: plan.queueEntryId,
      beforeQueueEntryId: plan.beforeQueueEntryId,
      plannedOrder: plan.plannedOrder,
    }).then((answer) => {
      if (!isQueuedTurnStoreScope(scopeKey)) return;
      const settled = settleQueuedTurnMove(
        draftStore.getQueuedTurns(scopeKey),
        id,
        plan.requestId,
        answer,
        plan.ownerOrder,
      );
      // The row started or was removed, or a later move of it settles it.
      if (!settled) return;
      saveQueuedTurnSnapshots(scopeKey, settled);
      if (activeComposerScopeKeyRef.current !== scopeKey) return;
      setQueuedTurnsState(settled);
      if (answer.failure) setSendError(answer.failure);
    });
  };
  /** Pauses or resumes `queued`; see `setQueuedTurnPausedIn`. */
  const setQueuedTurnPaused = (queued: QueuedTurnDraft, paused: boolean): void => {
    const scopeKey = composerScopeKey;
    setSendError(undefined);
    const run = async (): Promise<void> => {
      const failure = await setQueuedTurnPausedIn({
        queued,
        paused,
        read: () => draftStore.getQueuedTurns(scopeKey),
        write: (turns) => {
          saveQueuedTurnSnapshots(scopeKey, turns);
          if (activeComposerScopeKeyRef.current === scopeKey) setQueuedTurnsState(turns);
        },
        desktopApi: props.desktopApi,
        federationTarget:
          props.thread?.federation?.ref.target
          ?? readRendererFederationTarget(),
      });
      if (failure && activeComposerScopeKeyRef.current === scopeKey) {
        setSendError(failure);
      }
    };
    // Only a request to the owner can be in flight.
    void (queued.queueEntryId ? runQueuedRowAction(queued, run) : run());
  };
  const preserveCancelledQueuedTurnInScope = (
    scopeKey: string,
    queued: QueuedTurnDraft,
  ): void => {
    const current = draftStore.getQueuedTurns(scopeKey);
    const preserved = {
      ...queued,
      backendQueuePending: false,
      queueEntryId: undefined,
      scheduledActionId: undefined,
    };
    const nextQueuedTurns = current.some((candidate) => candidate.id === queued.id)
      ? current.map((candidate) =>
          candidate.id === queued.id ? preserved : candidate
        )
      : [...current, preserved];
    saveQueuedTurnSnapshots(scopeKey, nextQueuedTurns);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setQueuedTurnsState(nextQueuedTurns);
    }
  };
  const readQueuedMessage = async (queued: QueuedTurnDraft, forEdit = false) => {
    if (queued.queueEntryId) {
      if (!props.desktopApi?.readQueuedTurn || !props.thread) {
        throw new Error("Full queued message content is unavailable. The message remains queued.");
      }
      return await props.desktopApi.readQueuedTurn({
        backend: props.thread.source,
        threadId: props.thread.id,
        queueEntryId: queued.queueEntryId,
        forEdit,
        federationTarget: props.thread.federation?.ref.target ?? readRendererFederationTarget(),
      });
    }
    const payload = await buildQueuedTurnPayload(queued);
    return { queueEntryId: queued.id, contentHash: "", input: payload.input };
  };

  // A failed row is a local copy of a failed scheduled action. Removing it
  // here alone lasts until the next projection reads the owner's failures,
  // so the operator's delete, edit, or send also dismisses it on the owner.
  const dismissFailedScheduledAction = async (
    queued: QueuedTurnDraft,
  ): Promise<void> => {
    if (!queued.failedScheduledActionId || !props.desktopApi?.cancelScheduledThreadAction) {
      return;
    }
    try {
      await props.desktopApi.cancelScheduledThreadAction({
        federationTarget: props.thread?.federation?.ref.target
          ?? rendererFederationTarget,
        id: queued.failedScheduledActionId,
      });
    } catch {
      // An owner that predates dismissal refuses a failed action. The row
      // still leaves this window, as it always did.
    }
  };

  const cancelServerManagedQueuedTurn = async (
    queued: QueuedTurnDraft,
    scopeKey = composerScopeKey,
    expectedContentHash?: string,
  ): Promise<"cancelled" | "already_admitted" | "failed"> => {
    const reportError = (message: string): void => {
      if (activeComposerScopeKeyRef.current === scopeKey) {
        setSendError(message);
      }
    };
    if (queued.scheduledActionId) {
      if (!props.desktopApi?.cancelScheduledThreadAction) {
        reportError("Scheduled action cancellation is unavailable.");
        return "failed";
      }
      try {
        await props.desktopApi.cancelScheduledThreadAction({
          federationTarget: props.thread?.federation?.ref.target
            ?? rendererFederationTarget,
          id: queued.scheduledActionId,
        });
        return "cancelled";
      } catch (error) {
        reportError(error instanceof Error ? error.message : String(error));
        return "failed";
      }
    }
    if (queued.failedScheduledActionId) {
      // Steering a failed row delivers it, so its failure is settled too.
      await dismissFailedScheduledAction(queued);
      return "cancelled";
    }
    if (!queued.queueEntryId) {
      return "cancelled";
    }
    if (!props.desktopApi?.cancelQueuedTurn) {
      reportError("Queued turn cancellation is unavailable.");
      return "failed";
    }
    try {
      const federationTarget =
        props.thread?.federation?.ref.target
        ?? readRendererFederationTarget();
      const response = await props.desktopApi.cancelQueuedTurn({
        ...(federationTarget ? { federationTarget } : {}),
        queueEntryId: queued.queueEntryId,
        expectedContentHash,
      });
      if (!response.cancelled) {
        if (response.disposition === "already_admitted") {
          // The owner records admission before awaiting backend startup so a
          // second cancellation cannot race back into the FIFO. Until startup
          // returns a turn id, however, this draft is still the recovery copy
          // for a possible failed lifecycle event. Keep it visible and durable
          // until `started` or `failed` resolves the admission.
          if (response.turnId) {
            removeQueuedTurnInScope(scopeKey, queued);
          }
          if (activeComposerScopeKeyRef.current === scopeKey) {
            setSendError(undefined);
          }
          return "already_admitted";
        }
        reportError(response.disposition === "content_changed"
          ? "The queued message changed. Open it again before editing."
          : "The queued turn is no longer waiting.");
        return "failed";
      }
      return "cancelled";
    } catch (error) {
      reportError(error instanceof Error ? error.message : String(error));
      return "failed";
    }
  };
  /** Runs one owner-side Edit or Delete per row; a click while one runs is dropped. */
  const runQueuedRowAction = async (
    queued: QueuedTurnDraft,
    action: () => Promise<void>,
  ): Promise<void> => {
    const inFlight = queuedRowActionIdsRef.current;
    if (inFlight.has(queued.id)) return;
    inFlight.add(queued.id);
    try {
      await action();
    } finally {
      inFlight.delete(queued.id);
    }
  };
  const acknowledgeQueuedFailure = (queued: QueuedTurnDraft): void => {
    turnFailureAcknowledgements.dismissMatching(failureScope, queued.holdReason ?? queued.errorMessage);
  };
  const reportQueuedFailure = (
    message: string,
    scopeKey = composerScopeKey,
  ): void => {
    turnFailureAcknowledgements.reportQueueFailure(failureScope, message);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setSendError(message);
    }
  };
  const reportedQueueRepliesRef = useRef(new Set<string>());
  const reportAcceptedReply = useCallback((thread: NavigationThreadSummary, queueEntryId?: string): void => {
    if (queueEntryId) {
      const reported = reportedQueueRepliesRef.current;
      if (reported.has(queueEntryId)) return;
      reported.add(queueEntryId);
      if (reported.size > 128) reported.delete(reported.values().next().value!);
    }
    props.onUserRepliedToThread?.(thread);
  }, [props.onUserRepliedToThread]);
  const releaseHeldQueuedTurn = async (
    queued: QueuedTurnDraft,
    scopeKey = composerScopeKey,
  ): Promise<void> => {
    acknowledgeQueuedFailure(queued);
    if (queued.scheduledActionId) {
      sendQueuedTurnNow(queued);
      return;
    }
    if (!queued.queueEntryId || !props.desktopApi?.releaseQueuedTurn) {
      reportQueuedFailure("Queued turn retry is unavailable.", scopeKey);
      return;
    }
    const scopeIsVisible = (): boolean =>
      activeComposerScopeKeyRef.current === scopeKey;
    updateSending(true);
    setSendError(undefined);
    try {
      const federationTarget =
        props.thread?.federation?.ref.target
        ?? readRendererFederationTarget();
      const response = await props.desktopApi.releaseQueuedTurn({
        ...(federationTarget ? { federationTarget } : {}),
        queueEntryId: queued.queueEntryId,
      });
      if (response.disposition === "started") {
        removeQueuedTurnInScope(scopeKey, queued);
        if (response.turnId) {
          if (scopeIsVisible()) {
            if (updateActiveTurnId(response.turnId, { scopeKey })) {
              props.onActiveTurnIdChange?.(response.turnId);
            }
          } else if (!terminalTurnKeysRef.current.has(`${scopeKey}:${response.turnId}`)) {
            props.onActiveTurnIdChange?.(response.turnId);
          }
        }
        if (props.thread) {
          reportAcceptedReply(props.thread, queued.queueEntryId);
        }
        if (scopeIsVisible() && (!response.turnId || !terminalTurnKeysRef.current.has(`${scopeKey}:${response.turnId}`))) {
          props.onPendingStatusChange?.("Thinking");
        }
        return;
      }
      if (response.disposition === "blocked") {
        const message =
          response.errorMessage ?? "The provider still could not start this turn.";
        updateQueuedTurnInScope(scopeKey, queued, (current) => ({
          ...current,
          manualReleaseRequired: true,
          holdReason: message,
        }));
        reportQueuedFailure(message, scopeKey);
        return;
      }
      const message = response.disposition === "busy"
        ? "Wait for the active turn to finish before retrying this message."
        : response.disposition === "not_head"
          ? "Retry the first held message before this one."
          : "This queued message is no longer held for retry.";
      reportQueuedFailure(message, scopeKey);
    } catch (error) {
      reportQueuedFailure(error instanceof Error ? error.message : String(error), scopeKey);
    } finally {
      if (scopeIsVisible()) {
        updateSending(false);
      }
    }
  };
  const removeLocalQueuedTurn = (queued: QueuedTurnDraft): void => {
    setQueuedTurnsState((current) =>
      current.filter((candidate) => candidate.id !== queued.id)
    );
  };
  const claimQueuedTurn = (queued: QueuedTurnDraft): QueuedTurnDraft | undefined => {
    if (!isQueuedTurnStoreScope(composerScopeKey)) {
      return queued;
    }

    const claimed = draftStore.removeQueuedTurnById(composerScopeKey, queued.id);
    if (!claimed) {
      removeLocalQueuedTurn(queued);
      return undefined;
    }

    removeLocalQueuedTurn(queued);
    return claimed as QueuedTurnDraft;
  };
  const restoreClaimedQueuedTurn = (
    queued: QueuedTurnDraft,
    scopeKey = composerScopeKey,
  ): void => {
    const current = draftStore.getQueuedTurns(scopeKey) as QueuedTurnDraft[];
    if (current.some((candidate) => candidate.id === queued.id)) {
      return;
    }

    const nextQueuedTurns = [queued, ...current];
    saveQueuedTurnSnapshots(scopeKey, nextQueuedTurns);
    if (activeComposerScopeKeyRef.current === scopeKey) {
      setQueuedTurnsState(nextQueuedTurns);
    }
  };
  const restoreQueuedTurnIfClaimed = (
    queued: QueuedTurnDraft | undefined,
    queueClaimed: boolean | undefined,
    scopeKey = composerScopeKey,
  ): void => {
    if (queued && queueClaimed) {
      restoreClaimedQueuedTurn(queued, scopeKey);
    }
  };
  const releaseQueuedTurnScopeLockIfClaimed = (
    queued: QueuedTurnDraft | undefined,
    queueClaimed: boolean | undefined,
  ): void => {
    if (queued && queueClaimed) {
      globalQueuedTurnReleaseScopeKeys.delete(composerScopeKey);
    }
  };
  const setPendingSteer = (nextPendingSteer?: PendingSteerDraft): void => {
    if (nextPendingSteer?.status === "pending") {
      savePendingSteerSnapshot(composerScopeKey, nextPendingSteer);
    } else {
      savePendingSteerSnapshot(composerScopeKey);
    }
    setPendingSteerState(nextPendingSteer);
  };
  const updatePendingSteer = (
    updater: (current?: PendingSteerDraft) => PendingSteerDraft | undefined,
  ): void => {
    setPendingSteerState((current) => {
      const nextPendingSteer = updater(current);
      if (nextPendingSteer?.status === "pending") {
        savePendingSteerSnapshot(composerScopeKey, nextPendingSteer);
      } else {
        savePendingSteerSnapshot(composerScopeKey);
      }
      return nextPendingSteer;
    });
  };
  useEffect(() => {
    const hasFutureScheduledQueue = queuedTurns.some((entry) =>
      Boolean(getFutureScheduledSendAt(entry.scheduledSendAt))
    );
    const hasPendingPrAutoDispatch = Boolean(
      prAutoDispatchPending
      && getFutureScheduledSendAt(prAutoDispatchPending.scheduledAt),
    );
    if (
      !futureScheduledDraftSendAt
      && !hasFutureScheduledQueue
      && !hasPendingPrAutoDispatch
    ) {
      return;
    }

    const timer = window.setInterval(() => {
      setScheduleTick((current) => current + 1);
    }, 1_000);

    return () => {
      window.clearInterval(timer);
    };
  }, [futureScheduledDraftSendAt, prAutoDispatchPending, queuedTurns]);

  useEffect(() => {
    if (scheduledDraftSendAt && !futureScheduledDraftSendAt) {
      setScheduledDraftSendAt(undefined);
      setScheduleArmed(true);
    }
  }, [futureScheduledDraftSendAt, scheduledDraftSendAt]);

  const persistLaunchpadDraftSnapshot = (
    scopeKey: string,
    snapshot: ComposerDraftSnapshot,
  ): void => {
    const directoryKey = getEditableLaunchpadDirectoryKey(scopeKey);
    const updateLaunchpad = launchpadUpdateRef.current;
    if (!directoryKey || !updateLaunchpad || launchpadMaterializingRef.current) {
      return;
    }

    void updateLaunchpad(directoryKey, {
      editorDocument:
        snapshot.editorDocument as Record<string, unknown> | undefined,
      imageAttachments:
        snapshot.imageAttachments.length > 0 ? snapshot.imageAttachments : undefined,
      fileAttachments:
        snapshot.fileAttachments?.length ? snapshot.fileAttachments : undefined,
      prompt: serializeDraftWithSkillTokens(snapshot.draft, snapshot.skillTokens),
    }, {
      // A scope left behind can share its key with the launchpad now open
      // for another owner. Its text goes to its own owner's draft.
      owner: getEditableLaunchpadOwner(scopeKey),
    });
  };
  const flushComposerDraftSnapshot = (
    scopeKey: string,
    snapshot: ComposerDraftSnapshot,
  ): void => {
    if (resolveLaunchpadComposerScope(draftStore, scopeKey) !== scopeKey) return;
    saveComposerDraftSnapshot(scopeKey, snapshot);
    persistLaunchpadDraftSnapshot(scopeKey, snapshot);
  };
  const withoutReviewPlaceholder = (snapshot: ComposerDraftSnapshot): ComposerDraftSnapshot => ({
    ...snapshot,
    draft: "",
    editorDocument: undefined,
  });
  const discardReviewPlaceholder = (scopeKey: string, snapshot: ComposerDraftSnapshot): ComposerDraftSnapshot => {
    const remaining = withoutReviewPlaceholder(snapshot);
    if (hasComposerDraftContent(remaining)) {
      flushComposerDraftSnapshot(scopeKey, remaining);
    } else {
      clearComposerDraftSnapshot(scopeKey);
      persistLaunchpadDraftSnapshot(scopeKey, remaining);
    }
    return remaining;
  };
  const restoreRejectedReviewDraft = (scopeKey: string, snapshot: ComposerDraftSnapshot): boolean => {
    const live = isLiveComposerScope(scopeKey);
    // The bare command stands in for panel state, which only exists in the
    // live composer. Keep its attachments if the panel cannot be restored.
    const recoverable = !live && snapshot.draft.trim() === "/review"
      ? withoutReviewPlaceholder(snapshot) : snapshot;
    return hasComposerDraftContent(recoverable)
      && restoreSubmittedComposerDraftInScope(scopeKey, recoverable)
      && live;
  };
  const updateActiveTurnId = (
    nextTurnId?: string,
    options?: { confirmed?: boolean; review?: boolean; scopeKey?: string },
  ): boolean => {
    const targetScopeKey = options?.scopeKey ?? composerScopeKey;
    if (
      activeComposerScopeKeyRef.current !== targetScopeKey
      || (nextTurnId && terminalTurnKeysRef.current.has(`${targetScopeKey}:${nextTurnId}`))
    ) {
      return false;
    }
    if (options?.review) {
      activeReviewTurnIdRef.current = nextTurnId;
    } else if (!nextTurnId || activeReviewTurnIdRef.current !== nextTurnId) {
      activeReviewTurnIdRef.current = undefined;
    }
    if (!nextTurnId) {
      confirmedActiveTurnIdRef.current = undefined;
    } else if (options?.confirmed) {
      confirmedActiveTurnIdRef.current = nextTurnId;
    } else if (confirmedActiveTurnIdRef.current !== nextTurnId) {
      confirmedActiveTurnIdRef.current = undefined;
    }
    activeTurnIdRef.current = nextTurnId;
    setActiveTurnId(nextTurnId);
    return true;
  };
  const trigger = findSkillTrigger(draft, selectionStart);
  const slashTrigger = findSlashCommandTrigger(draft, selectionStart);
  const [, setReferenceSelectionRevision] = useState(0);
  const referenceTriggers = inputRef.current?.getReferenceTriggers();
  const directoryRefTrigger = referenceTriggers
    ? referenceTriggers["@"]
    : findDirectoryReferenceTrigger(draft, selectionStart);
  const emojiAutocomplete = useComposerEmojiAutocomplete({
    draft,
    input: inputRef.current,
    scopeKey: `${props.launchpad?.directoryKey ?? ""}:${props.thread?.id ?? ""}`,
    selectionStart,
  });
  // `#` is the one trigger whose query spans spaces — thread titles have
  // spaces in them — so unlike `@` and `$` nothing retires it. Left alone,
  // a `#` anywhere in a sentence keeps the picker armed and the federated
  // search re-firing for the whole rest of the line. Anchors that have
  // gone cold are remembered here and their `#` reads as prose again.
  const [coldHashAnchors, setColdHashAnchors] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const rawHashReferenceTrigger = referenceTriggers
    ? referenceTriggers["#"]
    : findHashReferenceTrigger(draft, selectionStart);
  const hashReferenceDismissal = useHashReferenceDismissal(
    rawHashReferenceTrigger,
    `${props.launchpad?.directoryKey}:${props.thread?.id}`,
  );
  const rawHashReferenceQuery = rawHashReferenceTrigger?.query;
  const hashReferenceTrigger =
    rawHashReferenceTrigger
    && !isHashReferenceQueryCold(coldHashAnchors, rawHashReferenceTrigger.query)
    && !hashReferenceDismissal.dismissed
      ? rawHashReferenceTrigger
      : undefined;
  const mentionNavigation = useComposerMentionSources({
    desktopApi: props.desktopApi,
    federationTarget: filesystemFederationTarget,
  });
  const {
    available: federatedHashSearchAvailable,
    loading: federatedHashSearchLoading,
    results: federatedHashSearchResults,
    settledQuery: federatedHashSearchSettledQuery,
  } = useComposerThreadSearch({
    query: hashReferenceTrigger?.query ?? "",
    viewerSearch: mentionNavigation.viewerSearch,
    search: props.desktopApi?.jumpSearchRemoteThreads,
  });
  // Have the peers answered about *this* query? `loading` is set inside
  // the hook's effect, so for one commit after a keystroke it still reads
  // `false` while holding the previous query's results — long enough for
  // a retirement check to mistake it for a settled empty answer and kill
  // the anchor before the search ever left the building.
  const federatedHashSearchSettled =
    !federatedHashSearchAvailable
    || (!federatedHashSearchLoading
      && federatedHashSearchSettledQuery === (rawHashReferenceQuery ?? "").trim());
  const mentionNavigationQuery = directoryRefTrigger?.query ?? hashReferenceTrigger?.query;
  const ensureMentionNavigation = mentionNavigation.ensureLoaded;
  const releaseMentionNavigation = mentionNavigation.release;
  useEffect(() => {
    if (mentionNavigationQuery === undefined) {
      releaseMentionNavigation();
    } else {
      ensureMentionNavigation(mentionNavigationQuery);
    }
  }, [ensureMentionNavigation, mentionNavigationQuery, releaseMentionNavigation]);
  const localHashSearchSettled = !mentionNavigation.loading
    && mentionNavigation.settledQuery === (rawHashReferenceQuery ?? "").trim().toLowerCase();
  const threadSkillProfile = props.thread?.codexSkillProfile;
  const launchpadSkillProfile = props.launchpad?.backend === "codex"
    ? props.codexSkillProfiles?.find(({ id }) => id === props.launchpad?.codexSkillProfileId)
    : undefined;
  const profileName = threadSkillProfile?.profileName ?? launchpadSkillProfile?.name;
  const hiddenSkillNames = threadSkillProfile?.hiddenSkills ?? launchpadSkillProfile?.hiddenSkills;
  const hiddenSkills = useMemo(() => new Set(hiddenSkillNames), [hiddenSkillNames]);
  const matchingSkills = useMemo(() => {
    if (!trigger) {
      return [];
    }

    return filterSkillAutocompleteCandidates(props.skills, trigger.query);
  }, [props.skills, trigger]);
  const filteredSkills = useMemo(() => matchingSkills.filter(({ name }) => !hiddenSkills.has(name)), [matchingSkills, hiddenSkills]);
  const hiddenMatchingSkills = useMemo(() => matchingSkills.filter(({ name }) => hiddenSkills.has(name)), [matchingSkills, hiddenSkills]);
  const draftHiddenSkills = useMemo(() => [...new Set(
    listMentionedSkills(canonicalDraft, (hiddenSkillNames ?? []).map((name) => ({ name })))
      .filter(({ name }) => hiddenSkills.has(name))
      .map(({ name }) => name),
  )],
  [canonicalDraft, hiddenSkillNames, hiddenSkills]);
  // Chips minted before the catalog loaded learn whether their name is
  // shared as soon as it does.
  const displaySkillTokens = useMemo(
    () => applySkillOriginVisibility(skillTokens, props.skills).map((token) =>
      !token.kind && hiddenSkills.has(token.name) ? { ...token, hiddenByProfile: true } : token),
    [hiddenSkills, props.skills, skillTokens],
  );
  const skillOriginCard = useSkillOriginCard({
    desktopApi: props.desktopApi,
    remoteInstanceLabel: filesystemFederationTarget?.scope === "remote"
      ? props.thread?.federation?.instanceLabel ?? "the peer instance"
      : undefined,
    skills: props.skills,
  });
  // The folder card and the launchpad's folder notice. A peer's folders are
  // paths on that machine: no file manager here, and no move from here.
  const directoryReferenceCard = useComposerProjectFolders(props, filesystemFederationTarget?.scope !== "remote");
  const slashCommandSuggestions = useMemo(
    () => buildComposerSlashCommandSuggestions({
      providerCommands: props.providerCommands,
      backends: props.backends,
      localGoalThreadId,
      goalSupported: goalControls.state?.supported,
      supportsReview,
      supportsMcpInventory,
      supportsForkOrSubthread: supportsForkCommand || supportsSubthreadCommand,
      supportsLockCommand,
      supportsArtifactCommand,
    }),
    [
      goalControls.state?.supported,
      localGoalThreadId,
      props.backends,
      props.providerCommands,
      supportsArtifactCommand,
      supportsLockCommand,
      supportsMcpInventory,
      supportsReview,
      supportsForkCommand,
      supportsSubthreadCommand,
    ],
  );
  const slashPicker = useSlashPickerSources(
    slashCommandSuggestions,
    slashTrigger?.query,
    selectedSlashId,
    props,
    filesystemFederationTarget?.scope === "remote",
    draft,
  );
  const filteredSlashCommands = slashPicker.options;
  const selectedSlashIndex = slashPicker.selectedIndex;
  const activeSlashIndex = slashPicker.activeIndex;
  const filteredDirectoryRefs = useMemo(() => {
    if (!directoryRefTrigger) {
      return [];
    }

    return filterAtReferenceCandidates(
      mentionNavigation.directories,
      mentionNavigation.instances,
      directoryRefTrigger.query,
      mentionNavigation.ownerRankedDirectoryQuery,
    );
  }, [mentionNavigation.directories, mentionNavigation.instances, mentionNavigation.ownerRankedDirectoryQuery, directoryRefTrigger]);
  const directoryRefHints = useMemo(
    () => directoryLabelHints(filteredDirectoryRefs.flatMap((directory) =>
      directory.kind === "instance"
        ? []
        : [{
          key: directory.key,
          label: formatDirectoryDisplayLabel(directory) ?? directory.label,
          path: directory.path,
        }])),
    [filteredDirectoryRefs],
  );
  const {
    hasSeenPullRequests: hasSeenHashPullRequests,
    numericOrder: hashNumericOrder,
    options: filteredHashReferenceOptions,
    setNumericOrder: setHashNumericOrder,
  } = useComposerHashReferences({
    currentThread: props.thread,
    loadedThreads: props.threads,
    localThreads: mentionNavigation.threads,
    localSettledQuery: mentionNavigation.settledQuery,
    query: hashReferenceTrigger?.query,
    remoteThreads: federatedHashSearchResults,
    remoteSettledQuery: federatedHashSearchSettledQuery,
  });
  const {
    activeAutocompleteIndex,
    activeAutocompleteOptionId,
    activeHashReferenceIndex,
    autocompleteKey,
    autocompleteKind,
    autocompleteLength,
    autocompleteListboxId,
    clearHashReferenceSelection,
    hashReferenceOptionKeys,
    hasAutocompleteOptions,
    selectHashReferenceOption,
  } = useComposerAutocomplete({
    activeDirectoryRefIndex,
    activeEmojiIndex: emojiAutocomplete.activeIndex,
    activeSkillIndex,
    activeSlashIndex,
    composerScopeKey,
    directoryRefCount: filteredDirectoryRefs.length,
    directoryRefListboxId,
    directoryRefTrigger,
    dismissedAutocompleteKey,
    emojiCount: emojiAutocomplete.options.length,
    emojiListboxId: emojiAutocomplete.listboxId,
    emojiTrigger: emojiAutocomplete.trigger,
    federatedHashSearchLoading,
    filteredSkillCount: filteredSkills.length,
    hashReferenceListboxId,
    hashReferenceNumericOrder: hashNumericOrder,
    hashReferenceOptions: filteredHashReferenceOptions,
    hashReferenceTrigger,
    hasEnsureSkillsLoaded: Boolean(props.onEnsureSkillsLoaded),
    matchingSkillCount: matchingSkills.length,
    reviewConfigActive: Boolean(reviewConfig),
    skillListboxId,
    skillTrigger: trigger,
    slashCount: filteredSlashCommands.length,
    slashAvailableCount: slashPicker.availableCount,
    slashListboxId,
    slashTrigger,
  });
  // Directories the draft references: `@` chips only, from the token state
  // and the chips serialized in the draft. A path typed or pasted as plain
  // text is not a reference. Deleting a chip drops the reference.
  // Directories that are already linked (the launchpad's own directory; a
  // thread's linked directories, including worktree checkouts) are excluded
  // so send-time attach only sees new references.
  const listDraftReferencedDirectories = (
    text: string,
    tokens?: ComposerSkillToken[],
  ): NavigationDirectorySummary[] => {
    const excludePaths = [
      props.thread ? undefined : props.directory?.path,
      props.launchpad?.directoryPath,
      ...(props.thread?.linkedDirectories ?? []).flatMap((linked) => [
        linked.path,
        linked.worktreePath,
      ]),
    ].filter((path): path is string => Boolean(path));
    const excluded = new Set(excludePaths.map(normalizeDirectoryReferencePath));
    const fromTokens = resolveComposerDirectoryTokens(tokens, props.directories ?? [], excluded);
    // Mention queries and the loaded navigation page can contain different
    // directories. Resolve against the authoritative chip targets as well so
    // a tracked ancestor cannot replace a project absent from that page.
    const scanned = listReferencedDirectories(text, [
      ...(props.directories ?? []),
      ...fromTokens,
    ], {
      excludePaths,
      // A file chip's label can break the link syntax (`[id].tsx`); it then
      // serializes as a bare path, so pass its target from the token state.
      referencePaths: (tokens ?? []).flatMap((token) =>
        token.kind === "file" && token.path ? [token.path] : []),
    });
    const scannedPaths = new Set(scanned.map((directory) =>
      normalizeDirectoryReferencePath(directory.path!),
    ));
    return [...scanned, ...fromTokens.filter((directory) =>
      !scannedPaths.has(normalizeDirectoryReferencePath(directory.path!)),
    )];
  };
  const referencedDirectories = listDraftReferencedDirectories(
    canonicalDraft,
    skillTokens,
  );
  const reviewDirectory = useMemo(
    () =>
      findReviewDirectoryForWorkspace({
        directories: props.directories,
        directory: props.directory,
        thread: props.thread,
        workspaceCwd: reviewConfig?.workspaceCwd,
      }),
    [
      props.directories,
      props.directory,
      props.thread,
      reviewConfig?.workspaceCwd,
    ],
  );
  const reviewBranchThread = useMemo(
    () =>
      reviewThreadForWorkspace({
        cwd: reviewConfig?.workspaceCwd,
        directory: reviewDirectory,
        thread: props.thread,
      }),
    [reviewConfig?.workspaceCwd, reviewDirectory, props.thread],
  );
  const reviewBranchPickerOptions = useMemo(
    () =>
      buildReviewBranchPickerOptions({
        directory: reviewDirectory,
        thread: reviewBranchThread,
      }),
    [reviewDirectory, reviewBranchThread],
  );
  const defaultReviewBranch = useMemo(
    () =>
      buildReviewBranchOptions({
        directory: reviewDirectory,
        thread: reviewBranchThread,
      })[0] ?? "main",
    [reviewDirectory, reviewBranchThread],
  );
  const reviewCommitOptions = useMemo(
    () => buildReviewCommitOptions(reviewDirectory),
    [reviewDirectory],
  );
  // Directory rows describe this window's instance. A pinned peer thread's
  // checkouts live on the peer, so local rows cannot stand in for them.
  const reviewThreadFederationTarget = props.thread?.federation?.ref.target;
  const reviewPrIndex = useMemo(() => indexReviewWorkspacePullRequests(props.thread), [props.thread]);
  const reviewDirectoriesShareThreadAuthority =
    reviewThreadFederationTarget?.scope === "remote"
      ? rendererFederationTarget?.scope === "remote"
        && rendererFederationTarget.instanceId === reviewThreadFederationTarget.instanceId
      : rendererFederationTarget?.scope !== "remote";
  const reviewWorkspaceOptions = useMemo(() => {
    const linked = buildReviewWorkspaceOptions(props.thread);
    // A remote execution workspace reviews on its host, so no local checkout
    // can stand in for one of its projects either.
    if (
      linked.length === 0
      || !reviewDirectoriesShareThreadAuthority
      || props.thread?.codexEnvironmentRuntime?.executionTarget === "remote"
    ) {
      return linked;
    }
    const coveredPullRequestUrls = new Set<string>();
    for (const workspace of linked) {
      for (const pr of reviewWorkspacePullRequests({
        cwd: workspace.cwd,
        directory: findReviewDirectoryForWorkspace({
          directories: props.directories,
          directory: props.directory,
          thread: props.thread,
          workspaceCwd: workspace.cwd,
        }),
        thread: props.thread,
        index: reviewPrIndex,
      })) {
        coveredPullRequestUrls.add(pr.url);
      }
    }
    return [
      ...linked,
      ...buildUnlinkedReviewWorkspaceOptions({
        coveredPullRequestUrls,
        directories: props.directories,
        seen: new Set(linked.map((option) => option.cwd)),
        thread: props.thread,
      }),
    ];
  }, [
    props.directories,
    props.directory,
    props.thread,
    reviewPrIndex,
    reviewDirectoriesShareThreadAuthority,
  ]);
  const reviewWorkspaceSelectionRequired = reviewWorkspaceOptions.length > 1;
  const reviewPullRequestState = useMemo(
    () =>
      reviewPullRequestsFor({
        cwd: reviewConfig?.workspaceCwd ?? reviewWorkspaceOptions[0]?.cwd,
        directory: reviewDirectory,
        thread: props.thread,
        index: reviewPrIndex,
      }),
    [
      reviewConfig?.workspaceCwd,
      reviewDirectory,
      reviewWorkspaceOptions,
      props.thread,
      reviewPrIndex,
    ],
  );
  // PR selection spans the thread's attached repositories. Keep the matching
  // workspaces with each choice so choosing a PR also routes its review.
  const reviewPullRequestOptions = useMemo(() => {
    const options = new Map<string, { pr: PrSummary; workspaces: string[] }>();
    for (const workspace of reviewWorkspaceOptions) {
      const directory = findReviewDirectoryForWorkspace({
        directories: props.directories,
        directory: props.directory,
        thread: props.thread,
        workspaceCwd: workspace.cwd,
      });
      for (const pr of reviewPullRequestsFor({
        cwd: workspace.cwd, directory, thread: props.thread, index: reviewPrIndex,
      }).candidates) {
        const option = options.get(pr.url);
        if (option) {
          option.workspaces.push(workspace.cwd);
        } else {
          options.set(pr.url, { pr, workspaces: [workspace.cwd] });
        }
      }
    }
    return [...options.values()];
  }, [reviewWorkspaceOptions, props.directories, props.directory, props.thread, reviewPrIndex]);
  // The list follows the chosen project. Before one is chosen it spans every
  // project, and choosing a PR chooses its project.
  const reviewPullRequestOptionsForWorkspace = (
    workspaceCwd: string | undefined,
  ): typeof reviewPullRequestOptions =>
    workspaceCwd
      ? reviewPullRequestOptions.filter((option) =>
          option.workspaces.includes(workspaceCwd)
        )
      : reviewPullRequestOptions;
  const reviewPullRequests = reviewPullRequestOptionsForWorkspace(
    reviewConfig?.workspaceCwd,
  ).map((option) => option.pr);
  // A repository prefix only earns its width when the choices span more than
  // one repository. Two worktrees of one repository list the same PRs, and a
  // shared owner repeated on every row pushes the branch out of a narrow
  // select. The owner returns only when two repositories share a name.
  const reviewPullRequestRepositoryCount = new Set(
    reviewPullRequests.map((pr) => `${pr.org}/${pr.repo}`.toLowerCase()),
  ).size;
  const reviewPullRequestRepositoryNamesAmbiguous = new Set(
    reviewPullRequests.map((pr) => pr.repo.toLowerCase()),
  ).size < reviewPullRequestRepositoryCount;
  const reviewPullRequestRepositoryLabel = (pr: PrSummary): string =>
    reviewPullRequestRepositoryCount < 2
      ? ""
      : reviewPullRequestRepositoryNamesAmbiguous
        ? `${pr.org}/${pr.repo}`
        : pr.repo;
  const selectedReviewPullRequests = reviewPullRequests
    .filter((pr) => reviewConfig?.pullRequestUrls?.includes(pr.url));
  // The branch, sync and workspace lines below describe one PR.
  const selectedReviewPullRequest = selectedReviewPullRequests.length === 1
    ? selectedReviewPullRequests[0]
    : undefined;
  // Several PRs queue one review each, through the owner's review queue, so
  // only a thread composer whose owner takes queued reviews offers checkboxes.
  const reviewPullRequestsMultiple = Boolean(
    props.thread
    && !props.launchpad
    && props.desktopApi?.createScheduledThreadAction,
  );
  const reviewPullRequestBatch = selectedReviewPullRequests.length > 1;
  const reviewThreadOwnerSummary = props.backends?.find(
    (candidate) => candidate.kind === props.thread?.source,
  );
  // A Claude thread reviews as Claude Code's /code-review unless the operator
  // picked another reviewer or mode.
  const claudeCodeReviewMode = prefersClaudeCodeReview({
    ownerSummary: reviewThreadOwnerSummary,
    requestedRunMode: reviewConfig?.runModeChosen ? reviewConfig.runMode : undefined,
    reviewerChosen: Boolean(reviewConfig?.reviewer),
    thread: props.thread,
  });
  // A bare /code-review opens the same panel as /review on a thread that
  // reviews as Claude Code, so the panel's targets, effort and Auto-fix apply.
  // With arguments it is Claude Code's own command and runs as typed.
  const codeReviewOpensReviewPanel = supportsReview
    && !props.launchpad
    && prefersClaudeCodeReview({
      ownerSummary: reviewThreadOwnerSummary,
      thread: props.thread,
    });
  // Running it (Enter in the menu) opens the panel; Tab or a click inserts
  // the command, so arguments such as `ultra` can still be typed after it.
  const runOpensReviewPanel = (command: SlashCommandSuggestion): boolean =>
    command.id === "review-current"
    || (codeReviewOpensReviewPanel
      && command.source === "provider"
      && isBareClaudeCodeReviewCommand(command.label));
  // A draft that opens the panel when sent or scheduled instead of going out.
  const draftOpensCodeReviewPanel = codeReviewOpensReviewPanel
    && isBareClaudeCodeReviewCommand(draft);
  // Together needs an owner that takes a combined target.
  const reviewPullRequestSetSupported =
    reviewThreadOwnerSummary?.capabilities.reviewPullRequestSet === true;
  const reviewOwnerTarget = reviewThreadFederationTarget ?? rendererFederationTarget;
  const reviewNextStepSupported = Boolean(props.thread)
    && supportsReviewNextStep(reviewOwnerTarget, reviewThreadOwnerSummary?.capabilities.reviewContinuationOwner);
  const reviewStepError = reviewNextStepError(reviewNextStepSupported, reviewConfig?.nextStep);
  const reviewStepBlocked = Boolean(reviewStepError);
  const reviewPullRequestsTogether = reviewPullRequestBatch
    && reviewPullRequestSetSupported
    && selectedReviewPullRequests.length <= PULL_REQUEST_SET_MAX
    && reviewConfig?.pullRequestsTogether === true;
  const reviewSeparateBatch = reviewPullRequestBatch && !reviewPullRequestsTogether;
  /**
   * Together runs on the PwrAgent Sub Agent, or as Claude Code's command. A
   * reviewer that runs neither reviews the checked pull requests separately,
   * as the disabled choice shows, rather than refusing to start.
   */
  const reviewPullRequestsTogetherRuns = (reviewerRunsSubAgent: boolean): boolean =>
    claudeCodeReviewMode || reviewerRunsSubAgent;
  // A Claude Code review starts at the thread's own effort.
  const defaultCodeReviewLevel = defaultClaudeCodeReviewLevel(props.thread?.reasoningEffort);
  const claudeCodeReviewLevel =
    reviewConfig?.codeReviewLevel ?? defaultCodeReviewLevel;
  // A bare pull request number names the checkout's own repository's, and
  // only when it has exactly one remote repository, as the owner decides.
  const reviewCodeReviewRepository = claudeCodeReviewRepository(
    reviewDirectory?.gitStatus?.remoteRepositories,
  );
  /**
   * Checked pull requests in the order they are reviewed: list order, or a
   * stack bottom first when they are reviewed together, which is the order
   * the owner gives a managed reviewer and Claude Code's command names them.
   */
  const orderSelectedReviewPullRequestUrls = (urls: readonly string[], together: boolean): string[] => {
    const wanted = new Set(urls);
    const seen = new Set<string>();
    const prs = orderReviewPullRequests(reviewPullRequestOptions.map((option) => option.pr))
      .filter((pr) => wanted.has(pr.url) && !seen.has(pr.url) && Boolean(seen.add(pr.url)));
    return (together ? orderPullRequestSet(prs, (pr) => pr).ordered : prs).map((pr) => pr.url);
  };
  // What a local review would cover that this PR does not, so the two targets
  // never read as interchangeable when they are not.
  const selectedReviewPullRequestSync = selectedReviewPullRequest && props.thread
    && reviewWorkspacePathMatches(reviewConfig?.workspaceCwd, findPrimaryReviewWorkspaceCwd(props.thread))
    ? describeAttachedPullRequestLocalSync({
        currentBranch:
          props.thread?.observedGitBranch ?? props.thread?.gitBranch,
        directoryGitStatus: reviewDirectory?.gitStatus,
        gitWorkingState: props.thread?.gitWorkingState,
        pr: selectedReviewPullRequest,
      })
    : undefined;
  // Only the targets the attached workspaces can actually run. An always-present row
  // that dead-ends on "no attached pull requests" is noise, and arrow-key
  // navigation has to walk the same list the operator can see.
  const reviewTargetOptions = (claudeCodeReviewMode
    ? CLAUDE_CODE_REVIEW_TARGET_OPTIONS
    : REVIEW_TARGET_OPTIONS).filter(
    (option) =>
      option.target !== "pullRequest" || reviewPullRequestOptions.length > 0,
  );
  // The option refs follow the drawn options, so focus finds the target there.
  const selectedReviewOptionIndex = reviewTargetOptions.findIndex(
    (option) => option.target === (reviewConfig?.target ?? "baseBranch"),
  );
  const parsedReviewCommand = supportsReview ? parseReviewCommand(draft) : undefined;
  const isBareReviewCommand = draft.trim() === "/review";
  // Only a composer that can act on /fork claims it. A launchpad, or a host
  // that wires no fork action, sends "/fork …" on as ordinary text.
  const forkCommand = supportsForkCommand || supportsSubthreadCommand
    ? parseForkCommand(draft)
    : undefined;
  const isCompactCommand = isComposerCompactDraft(draft, compactCommand);
  const mcpInventoryDetail: CodexMcpInventoryDetail | undefined =
    supportsMcpInventory && draft.trim().toLowerCase() === "/mcp"
      ? "toolsAndAuthOnly"
      : supportsMcpInventory && draft.trim().toLowerCase() === "/mcp verbose"
        ? "full"
        : undefined;
  const isReviewComposerOpen = Boolean(
    supportsReview && reviewConfig && parsedReviewCommand
  );
  const hasReviewPlaceholder = Boolean(reviewConfig && (parsedReviewCommand ?? parseReviewCommand(draft)));
  const hasReviewPlaceholderRef = useRef(hasReviewPlaceholder);
  hasReviewPlaceholderRef.current = hasReviewPlaceholder;
  // Dictation is the viewer's: this machine's microphone and key fill a local
  // draft, so a thread owned by a remote instance dictates the same way.
  const dictationApi = props.dictationAvailable && !props.composerCovered && !isReviewComposerOpen
    ? props.desktopApi?.dictation
    : undefined;
  // A send asked for while dictation is live. It runs only once the
  // transcript is in the draft, so a message never leaves without the words
  // being spoken; a dictation that is cancelled or fails drops it.
  const sendAfterDictationRef = useRef<{
    scopeKey: string;
    mode: "default" | "steer" | "interrupt";
    options?: { restoreComposerFocus?: boolean };
    ready: boolean;
  }>(undefined);
  const dictation = useComposerDictation(dictationApi, composerScopeKey, (text) => {
    if (activeComposerScopeKeyRef.current !== composerScopeKey) return false;
    // The caret lands after the transcript unless the operator has since
    // started typing in another field.
    const inserted = inputRef.current?.appendPlainText(text, { focusEnd: !isEditingOutsideComposer() }) === true;
    if (inserted && sendAfterDictationRef.current) sendAfterDictationRef.current.ready = true;
    return inserted;
  });
  const toggleDictation = (): void => {
    // Starting moves the keyboard into the draft, where Enter stops dictation.
    if (dictation.phase === "idle") inputRef.current?.focus({ synchronous: true });
    void dictation.toggle();
  };
  /**
   * Enter never submits a draft whose transcript is still pending: it finishes
   * dictation, and the next Enter sends.
   */
  const finishDictationInsteadOfSubmitting = (): boolean => {
    if (dictation.phase === "idle") return false;
    if (dictation.phase === "listening") void dictation.toggle();
    return true;
  };
  const cancelDictation = (): void => {
    sendAfterDictationRef.current = undefined;
    dictation.cancel();
  };
  const { label: dictationLabel, tooltip: dictationTooltip } = describeComposerDictationControl(
    dictation.phase,
    props.dictationProvider,
  );

  useEffect(() => {
    if (!isReviewComposerOpen) {
      return;
    }
    reviewOptionRefs.current[selectedReviewOptionIndex === -1 ? 0 : selectedReviewOptionIndex]?.focus();
  }, [isReviewComposerOpen, selectedReviewOptionIndex]);

  // Each mode offers its own targets. A target the other mode offered moves
  // to Current changes, which both take, rather than a hidden selection.
  useEffect(() => {
    const target = reviewConfig?.target;
    if (!isReviewComposerOpen || !target) return;
    const offered = (claudeCodeReviewMode
      ? CLAUDE_CODE_REVIEW_TARGET_OPTIONS
      : REVIEW_TARGET_OPTIONS).some((option) => option.target === target);
    if (!offered) {
      setReviewConfig((current) => current ? { ...current, target: "uncommittedChanges" } : current);
    }
  }, [claudeCodeReviewMode, isReviewComposerOpen, reviewConfig?.target]);

  useEffect(() => {
    if (!supportsReview && reviewConfig) {
      setReviewConfig(undefined);
    }
  }, [reviewConfig, supportsReview]);

  useEffect(() => {
    if (
      !isReviewComposerOpen ||
      reviewConfig?.target !== "baseBranch" ||
      reviewConfig.branchSource !== "auto" ||
      reviewConfig.branch === defaultReviewBranch
    ) {
      return;
    }

    setReviewConfig((current) => {
      if (
        current?.target !== "baseBranch" ||
        current.branchSource !== "auto" ||
        current.branch === defaultReviewBranch
      ) {
        return current;
      }

      return {
        ...current,
        branch: defaultReviewBranch,
      };
    });
  }, [
    defaultReviewBranch,
    isReviewComposerOpen,
    reviewConfig?.branch,
    reviewConfig?.branchSource,
    reviewConfig?.target,
  ]);

  useLayoutEffect(() => subscribeLaunchpadDraftHandoffs(draftStore, (scopeKey) => {
    if (activeComposerScopeKeyRef.current !== scopeKey) return;
    const saved = draftStore.get(scopeKey);
    if (!saved) return;
    latestDraftSnapshotRef.current = { scopeKey, snapshot: saved };
    setRewoundPromptScope(saved.rewoundPrompt ? scopeKey : undefined);
    rewoundPromptShownRef.current = Boolean(saved.rewoundPrompt);
    setDraft(saved.draft);
    setEditorDocument(saved.editorDocument);
    setSkillTokens(saved.skillTokens);
    setImageAttachments(saved.imageAttachments);
    setFileAttachments(saved.fileAttachments ?? []);
  }), [draftStore]);

  useEffect(() => {
    let refreshQueuedTurnsPending = false;
    let disposed = false;
    const unsubscribe = draftStore.subscribeQueuedTurns(() => {
      if (refreshQueuedTurnsPending) return;
      refreshQueuedTurnsPending = true;
      queueMicrotask(() => {
        refreshQueuedTurnsPending = false;
        if (
          disposed
          || activeComposerScopeKeyRef.current !== composerScopeKey
        ) {
          return;
        }
        setQueuedTurnsState(draftStore.getQueuedTurns(composerScopeKey));
      });
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [composerScopeKey, draftStore]);

  useEffect(() => {
    return () => {
      const latest = latestDraftSnapshotRef.current;
      if (hasReviewPlaceholderRef.current && draftStore.get(latest.scopeKey)?.tokenMiserSend?.kind !== "review") {
        discardReviewPlaceholder(latest.scopeKey, latest.snapshot);
        return;
      }
      flushComposerDraftSnapshot(latest.scopeKey, latest.snapshot);
    };
  }, []);

  useEffect(() => {
    if (props.launchpadError) {
      pendingDraftRetargetRef.current = undefined;
    }
  }, [props.launchpadError]);

  useEffect(() => {
    const previousScopeKey = activeComposerScopeKeyRef.current;
    if (previousScopeKey === composerScopeKey) {
      return;
    }

    recoveryEligibilityVersionRef.current += 1;
    recoveryLookupSequenceRef.current += 1;
    const pendingRetarget = pendingDraftRetargetRef.current;
    const retargetingDraft =
      pendingRetarget?.sourceScopeKey === previousScopeKey
      && pendingRetarget.targetScopeKey === composerScopeKey
        ? pendingRetarget
        : undefined;
    const previousSnapshot = retargetingDraft?.snapshot ?? {
      draft,
      editorDocument,
      imageAttachments,
      fileAttachments,
      skillTokens,
      ...(rewoundPromptScope === previousScopeKey ? { rewoundPrompt: true } : {}),
    };
    if (retargetingDraft) {
      pendingDraftRetargetRef.current = undefined;
      const savedTargetDraft = draftStore.get(composerScopeKey);
      const hydratedTargetDraft = hydrateComposerDraft(
        props.launchpad?.prompt ?? "",
        props.skills,
        threadLinks,
        pullRequestLinks,
      );
      const parkedTargetDraft = savedTargetDraft ?? {
        draft: hydratedTargetDraft.draft,
        editorDocument:
          props.launchpad?.editorDocument as JSONContent | undefined,
        imageAttachments: props.launchpad?.imageAttachments ?? [],
        fileAttachments: props.launchpad?.fileAttachments ?? [],
        skillTokens: hydratedTargetDraft.skillTokens,
      };
      if (hasComposerDraftSnapshotContent(parkedTargetDraft)) {
        draftStore.pushDraft(composerScopeKey, parkedTargetDraft);
      }

      clearComposerDraftSnapshot(previousScopeKey);
      const restoredSourceDraft = draftStore.popDraft(previousScopeKey);
      if (restoredSourceDraft) {
        saveComposerDraftSnapshot(previousScopeKey, restoredSourceDraft);
        persistLaunchpadDraftSnapshot(previousScopeKey, restoredSourceDraft);
      } else {
        persistLaunchpadDraftSnapshot(
          previousScopeKey,
          createEmptyComposerDraftSnapshot(),
        );
      }
      saveComposerDraftSnapshot(composerScopeKey, previousSnapshot);
      persistLaunchpadDraftSnapshot(composerScopeKey, previousSnapshot);
    } else if (hasReviewPlaceholder && draftStore.get(previousScopeKey)?.tokenMiserSend?.kind !== "review") {
      discardReviewPlaceholder(previousScopeKey, previousSnapshot);
    } else {
      flushComposerDraftSnapshot(previousScopeKey, previousSnapshot);
    }
    if (!props.thread && previousScopeKey.startsWith("thread:")) {
      globalQueuedTurnReleaseScopeKeys.delete(previousScopeKey);
    }

    activeComposerScopeKeyRef.current = composerScopeKey;
    // The editor remounts per scope (#1947) with one exception: the empty
    // editor a launchpad submission leaves behind follows the message into
    // its starting thread. Remounting there would drop focus, and any keys
    // typed straight after Enter. Anything after that remounts again, even
    // back to the scope key the editor was mounted under.
    const followsSubmission =
      startsFromLaunchpad(composerScopeKey, previousScopeKey)
      && !hasComposerDraftSnapshotContent(previousSnapshot)
      // Nothing to load into it. Returning to a starting thread that holds
      // a follow-up swaps content, which needs the remount.
      && !draftStore.hasDraftContent(composerScopeKey);
    // The second exception: the launchpad this editor was typing into just
    // became its thread, and `handoffLaunchpadComposer` already moved the
    // draft to the thread's scope. The editor goes with it. A rebuild would
    // drop the caret and any keys typed while the new editor mounted.
    const followsMaterialization =
      Boolean(props.thread)
      && resolveLaunchpadComposerScope(draftStore, previousScopeKey)
        === composerScopeKey;
    // Track the committed owner separately from the React key: an ordinary
    // switch replaces the editor, while the two handoffs above reuse it.
    // Focus requests must wait for this commit in either case.
    setEditorScope((mounted) => ({
      key: followsSubmission || followsMaterialization
        ? mounted.key
        : mounted.key === composerScopeKey
          ? `${composerScopeKey}#${++editorRemountSequenceRef.current}`
          : composerScopeKey,
      scopeKey: composerScopeKey,
    }));
    const current = pasteScopeRef.current;
    if (retargetingDraft && current.key === previousScopeKey) {
      current.key = composerScopeKey;
    }
    pasteScopeRef.current = {
      key: composerScopeKey,
      version: current.version + 1,
    };

    if (retargetingDraft) {
      setDraft(previousSnapshot.draft);
      setEditorDocument(previousSnapshot.editorDocument);
      setImageAttachments(previousSnapshot.imageAttachments);
      setFileAttachments(previousSnapshot.fileAttachments ?? []);
      setSkillTokens(previousSnapshot.skillTokens);
      setRewoundPromptScope(previousSnapshot.rewoundPrompt ? composerScopeKey : undefined);
      rewoundPromptShownRef.current = Boolean(previousSnapshot.rewoundPrompt);
      setPendingSteerState(undefined);
      setQueuedTurnsState([]);
    } else if (props.thread) {
      const saved = draftStore.get(composerScopeKey);
      const savedPendingSteer = draftStore.getPendingSteer(composerScopeKey);
      const savedQueuedTurns = draftStore.getQueuedTurns(composerScopeKey);
      setDraft(saved?.draft ?? "");
      setEditorDocument(saved?.editorDocument);
      setImageAttachments(saved?.imageAttachments ?? []);
      setFileAttachments(saved?.fileAttachments ?? []);
      setSkillTokens(saved?.skillTokens ?? []);
      setRewoundPromptScope(saved?.rewoundPrompt ? composerScopeKey : undefined);
      rewoundPromptShownRef.current = Boolean(saved?.rewoundPrompt);
      setPendingSteerState(
        savedPendingSteer ? { ...savedPendingSteer, status: "pending" } : undefined
      );
      setQueuedTurnsState(savedQueuedTurns);
    } else {
      setPendingSteerState(undefined);
      setQueuedTurnsState(draftStore.getQueuedTurns(composerScopeKey));
    }
    updateSending(false);
    setInterrupting(false);
    setSteering(false);
    steeringRequestIdRef.current = undefined;
    setScheduleMenuOpen(false);
    setScheduledDraftSendAt(undefined);
    setScheduleArmed(true);
    updateActiveTurnId(undefined);
    setActiveOptimisticMessageId(undefined);
    setReviewConfig(undefined);
  }, [composerScopeKey, draft, editorDocument, imageAttachments, fileAttachments, skillTokens, rewoundPromptScope]);

  useEffect(() => {
    const saved = draftStore.get(composerScopeKey);
    if (!saved) {
      return;
    }
    const latest = latestDraftSnapshotRef.current;
    if (latest.scopeKey !== composerScopeKey) {
      return;
    }
    if (
      latest.snapshot.draft.trim() ||
      latest.snapshot.skillTokens.length > 0 ||
      latest.snapshot.imageAttachments.length > 0 ||
      (latest.snapshot.fileAttachments?.length ?? 0) > 0
    ) {
      return;
    }

    setDraft(saved.draft);
    setEditorDocument(saved.editorDocument);
    setImageAttachments(saved.imageAttachments);
    setFileAttachments(saved.fileAttachments ?? []);
    setSkillTokens(saved.skillTokens);
    setRewoundPromptScope(saved.rewoundPrompt ? composerScopeKey : undefined);
    rewoundPromptShownRef.current = Boolean(saved.rewoundPrompt);
  }, [composerScopeKey, draftStore, draftStoreHydrationVersion]);

  useComposerAutocompleteEffects({
    skillQuery: trigger?.query,
    slashQuery: slashTrigger?.query,
    directoryQuery: directoryRefTrigger?.query,
    directoryKey: props.launchpad?.directoryKey,
    threadId: props.thread?.id,
    // Only a live `#` can go cold. A dismissed one has no rows because
    // Escape hid them, not because its query matched nothing.
    rawHashReferenceQuery: hashReferenceTrigger && rawHashReferenceQuery,
    federatedHashSearchSettled,
    localHashSearchSettled,
    hashOptionCount: filteredHashReferenceOptions.length,
    draft,
    autocompleteKey,
    dismissedAutocompleteKey,
    setActiveSkillIndex,
    setSelectedSlashId,
    setActiveDirectoryRefIndex,
    setColdHashAnchors,
    setDismissedAutocompleteKey,
  });

  useEffect(() => {
    deletedSkillTokenHistoryRef.current = [];
    if (skillTokens.length === 0 && draft.includes("](")) {
      const hydrated = hydrateComposerDraft(
        draft,
        props.skills,
        threadLinks,
        pullRequestLinks,
      );
      if (hydrated.skillTokens.length > 0) {
        // The paste update retained a rich document without mention nodes.
        // Let the controlled editor replace the literal references in place
        // so the visual chips and canonical draft remain in lockstep without
        // replaying the stale document over the hydrated result.
        setEditorDocument(undefined);
        setDraft(hydrated.draft);
        setSkillTokens(hydrated.skillTokens);
      }
    }
  }, [draft, props.skills, skillTokens.length, threadLinks]);

  useEffect(() => {
    if (!autocompleteKind) {
      return;
    }

    autocompleteOptionRefs.current[activeAutocompleteIndex]?.scrollIntoView?.({
      block: "nearest",
    });
  }, [activeAutocompleteIndex, autocompleteKind]);

  useLayoutEffect(() => {
    if (!autocompleteKind) {
      return;
    }

    const updateAutocompleteLayout = (): void => {
      const inputWrap = inputWrapRef.current;
      if (!inputWrap) {
        return;
      }

      const viewportPadding = 12;
      const gap = 10;
      const rect = inputWrap.getBoundingClientRect();
      // The thread layout clips below its header. Window bounds alone can
      // leave the picker's header behind that edge while its options fit.
      const pane = inputWrap.closest(".thread-view__layout")?.getBoundingClientRect();
      const visibleTop = Math.max(0, pane?.top ?? 0);
      const visibleBottom = Math.min(window.innerHeight, pane?.bottom ?? window.innerHeight);
      const availableAbove = rect.top - visibleTop - viewportPadding - gap;
      const availableBelow = visibleBottom - rect.bottom - viewportPadding - gap;
      const placement =
        availableAbove >= 180 || availableAbove >= availableBelow ? "above" : "below";
      const available = placement === "above" ? availableAbove : availableBelow;
      setAutocompleteLayout({
        placement,
        maxHeight: Math.max(0, Math.min(320, available)),
      });
    };

    updateAutocompleteLayout();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(updateAutocompleteLayout);
    if (inputWrapRef.current) observer?.observe(inputWrapRef.current);
    window.addEventListener("resize", updateAutocompleteLayout);
    window.addEventListener("scroll", updateAutocompleteLayout, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateAutocompleteLayout);
      window.removeEventListener("scroll", updateAutocompleteLayout, true);
    };
  }, [activeAutocompleteIndex, autocompleteKind]);

  const onEnsureSkillsLoaded = props.onEnsureSkillsLoaded;
  const isSlashSkillPicker = !trigger && Boolean(slashTrigger);
  const skillPickerScope = `${composerScopeKey}:${props.skillCatalogTargetKey ?? props.thread?.source ?? props.launchpad?.backend}`;
  const skillPickerLoadKey = trigger
    ? `${skillPickerScope}:skills:${trigger.start}`
    : slashTrigger
      ? `${skillPickerScope}:slash:${slashTrigger.start}`
      : undefined;
  const loadedSkillPickerRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!skillPickerLoadKey) {
      loadedSkillPickerRef.current = undefined;
      return;
    }
    if (!onEnsureSkillsLoaded || loadedSkillPickerRef.current === skillPickerLoadKey) {
      return;
    }
    // Query edits and streamed thread summaries can replace the callback.
    // Check freshness once per trigger opening, including an empty list.
    loadedSkillPickerRef.current = skillPickerLoadKey;
    void onEnsureSkillsLoaded(isSlashSkillPicker ? { includeCommands: true } : undefined);
  }, [
    onEnsureSkillsLoaded,
    isSlashSkillPicker,
    skillPickerLoadKey,
  ]);

  useEffect(() => {
    if (!isLaunchpad) {
      hydratedLaunchpadKeyRef.current = undefined;
      return;
    }

    // Keyed by scope: a starting thread and the directory's next draft share
    // a directory key but are separate composers.
    if (hydratedLaunchpadKeyRef.current === composerScopeKey) {
      return;
    }

    hydratedLaunchpadKeyRef.current = composerScopeKey;
    if (!props.launchpadMaterializing) beginLaunchpadComposition(draftStore, composerScopeKey);
    const saved = draftStore.get(composerScopeKey);
    if (saved) {
      setDraft(saved.draft);
      setEditorDocument(saved.editorDocument);
      setImageAttachments(saved.imageAttachments);
      setFileAttachments(saved.fileAttachments ?? []);
      setSkillTokens(saved.skillTokens);
    } else if (props.launchpadMaterializing) {
      resetComposerDraftAndState(composerScopeKey);
    } else {
      setComposerDraftFromCanonical(props.launchpad?.prompt ?? "");
      setEditorDocument(
        props.launchpad?.editorDocument as JSONContent | undefined,
      );
      setImageAttachments(props.launchpad?.imageAttachments ?? []);
      setFileAttachments(props.launchpad?.fileAttachments ?? []);
    }
    updateSending(false);
    setInterrupting(false);
    setSteering(false);
    updateActiveTurnId(undefined);
    setActiveOptimisticMessageId(undefined);
    setReviewConfig(undefined);
    setQueuedTurnsState(draftStore.getQueuedTurns(composerScopeKey));
    setPendingSteer(undefined);
    window.setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  }, [
    composerScopeKey,
    draftStore,
    isLaunchpad,
    props.launchpad?.directoryKey,
    props.launchpad?.prompt,
    props.skills,
  ]);

  useEffect(() => {
    if (!props.thread) {
      return;
    }

    activeComposerScopeKeyRef.current = composerScopeKey;
  }, [composerScopeKey, props.thread]);

  useEffect(() => {
    return () => {
      globalQueuedTurnReleaseScopeKeys.delete(composerScopeKey);
    };
  }, [composerScopeKey]);

  useEffect(() => {
    updateActiveTurnId(props.activeTurnId, {
      confirmed: Boolean(props.activeTurnId && props.activeTurnConfirmed),
    });

    if (!props.activeTurnId) {
      updateSending(false);
      setInterrupting(false);
      setSteering(false);
      steeringRequestIdRef.current = undefined;
    }
  }, [composerScopeKey, props.activeTurnConfirmed, props.activeTurnId]);

  useEffect(() => {
    if (!props.desktopApi?.onAgentEvent || !props.thread) {
      return;
    }

    const thread = props.thread;

    return props.desktopApi.onAgentEvent((event) => {
      const notificationThreadId =
        "threadId" in event.notification.params &&
        typeof event.notification.params.threadId === "string"
          ? event.notification.params.threadId
          : undefined;
      const statusRecord =
        event.notification.method === "thread/status/changed" &&
        typeof event.notification.params.status === "object" &&
        event.notification.params.status !== null
          ? (event.notification.params.status as { type?: unknown })
          : undefined;
      const startedTurnRecord =
        event.notification.method === "turn/started" &&
        typeof event.notification.params.turn === "object" &&
        event.notification.params.turn !== null
          ? (event.notification.params.turn as { id?: unknown })
          : undefined;
      const startedTurnId =
        typeof startedTurnRecord?.id === "string"
          ? startedTurnRecord.id
          : event.notification.method === "turn/started" &&
              typeof event.notification.params.turnId === "string"
            ? event.notification.params.turnId
            : undefined;
      const turnQueueRecord =
        event.notification.method === "thread/turnQueue/updated" &&
        typeof event.notification.params === "object" &&
        event.notification.params !== null
          ? (event.notification.params as {
              displayText?: unknown;
              model?: unknown;
              inputUpdated?: unknown;
              title?: unknown;
              origin?: unknown;
              errorMessage?: unknown;
              manualReleaseRequired?: unknown;
              concurrencyWait?: unknown;
              paused?: unknown;
              pauseRevision?: unknown;
              position?: unknown;
              queueEntryId?: unknown;
              queueEntryCreatedAt?: unknown;
              status?: unknown;
              turnId?: unknown;
            })
          : undefined;

      if (
        notificationThreadId &&
        typeof turnQueueRecord?.queueEntryId === "string" &&
        (
          turnQueueRecord.status === "queued"
          || turnQueueRecord.status === "held"
        )
      ) {
        // Mirror entries queued by OTHER windows (or other federated
        // viewers) — the FIFO lives in the owning instance's main
        // process and every surface should show its contents, not just
        // the window that submitted. Preserve richer local state on normal
        // admission events, but refresh previews when the owner edits input.
        const mirrorScopeKey = buildThreadComposerScopeKey(
          event.backend,
          notificationThreadId,
          event.federationTarget ?? { scope: "local" },
        );
        const mirrorCurrent = draftStore.getQueuedTurns(mirrorScopeKey);
        const matchingIndex = mirrorCurrent.findIndex(
          (queued) => queued.queueEntryId === turnQueueRecord.queueEntryId,
        );
        const manualReleaseRequired =
          turnQueueRecord.manualReleaseRequired === true
          || turnQueueRecord.status === "held";
        // A paused entry with a reason is held by its owner, such as a
        // wake-up its paused project keeps; the reason says why.
        const holdReason = (manualReleaseRequired || turnQueueRecord.paused === true)
          && typeof turnQueueRecord.errorMessage === "string"
            ? turnQueueRecord.errorMessage
            : undefined;
        const model = typeof turnQueueRecord.model === "string" ? turnQueueRecord.model : undefined;
        const rawConcurrencyWait = turnQueueRecord.concurrencyWait;
        const concurrencyWait: ProviderConcurrencyWaitState | undefined =
          rawConcurrencyWait
          && typeof rawConcurrencyWait === "object"
          && typeof (rawConcurrencyWait as { provider?: unknown }).provider === "string"
          && typeof (rawConcurrencyWait as { inFlightCount?: unknown }).inFlightCount === "number"
          && typeof (rawConcurrencyWait as { effectiveCap?: unknown }).effectiveCap === "number"
            ? (rawConcurrencyWait as ProviderConcurrencyWaitState)
            : undefined;
        const title =
          typeof turnQueueRecord.title === "string" && turnQueueRecord.title
            ? turnQueueRecord.title
            : undefined;
        // Every queued and held event carries the entry's whole state, so
        // an absent flag is an entry that is not paused.
        const ownerPause = {
          paused: turnQueueRecord.paused === true,
          ...(typeof turnQueueRecord.pauseRevision === "number"
            ? { pauseRevision: turnQueueRecord.pauseRevision }
            : {}),
        };
        let next: ComposerQueuedTurnSnapshot[] | undefined;
        if (matchingIndex >= 0) {
          next = mirrorCurrent.map((queued, index) =>
            index === matchingIndex
              ? withOwnerPause({
                  ...queued,
                  ...(turnQueueRecord.inputUpdated === true
                    && typeof turnQueueRecord.displayText === "string"
                    ? { text: turnQueueRecord.displayText }
                    : {}),
                  // An input edit retires the old title; a title refresh
                  // brings the new one. Admission events carry neither.
                  ...(title
                    ? { title }
                    : turnQueueRecord.inputUpdated === true
                      ? { title: undefined }
                      : {}),
                  model,
                  manualReleaseRequired,
                  holdReason,
                  concurrencyWait,
                }, ownerPause)
              : queued
          );
        } else if (!mirrorCurrent.some((queued) => queued.backendQueuePending)) {
          const mirrored = withOwnerPause<ComposerQueuedTurnSnapshot>({
              id: `backend-queued:${turnQueueRecord.queueEntryId}`,
              queueEntryId: turnQueueRecord.queueEntryId,
              ...(typeof turnQueueRecord.queueEntryCreatedAt === "number"
                ? { queueEntryCreatedAt: turnQueueRecord.queueEntryCreatedAt }
                : {}),
              model,
              manualReleaseRequired,
              holdReason,
              ...(concurrencyWait ? { concurrencyWait } : {}),
              ...(title ? { title } : {}),
              text:
                typeof turnQueueRecord.displayText === "string"
                  ? turnQueueRecord.displayText
                  : "",
              imageAttachments: [],
              fileAttachments: [],
          }, ownerPause);
          next = manualReleaseRequired && turnQueueRecord.position === undefined
            ? [mirrored, ...mirrorCurrent]
            : [...mirrorCurrent, mirrored];
        }
        if (next) {
          draftStore.setQueuedTurns(
            mirrorScopeKey,
            withOwnerQueueEntryPosition(next, turnQueueRecord.queueEntryId, turnQueueRecord.position),
          );
        }
      }

      if (
        notificationThreadId &&
        typeof turnQueueRecord?.queueEntryId === "string" &&
        (
          draftStore.getQueuedTurns(
            buildThreadComposerScopeKey(event.backend, notificationThreadId, event.federationTarget ?? { scope: "local" }),
          ).some(
            (queued) => queued.queueEntryId === turnQueueRecord.queueEntryId,
          )
          || (
            event.backend === thread.source
            && notificationThreadId === thread.id
            && queuedTurns.some(
              (queued) => queued.queueEntryId === turnQueueRecord.queueEntryId,
            )
          )
        )
      ) {
        const queueScopeKey = buildThreadComposerScopeKey(
          event.backend,
          notificationThreadId,
          event.federationTarget ?? { scope: "local" },
        );
        const queueEventIsCurrentThread =
          agentEventMatchesThread(event, thread, notificationThreadId);
        if (
          queueEventIsCurrentThread &&
          (turnQueueRecord.status === "started" ||
            turnQueueRecord.status === "terminal" ||
            turnQueueRecord.status === "failed" ||
            turnQueueRecord.status === "cancelled")
        ) {
          // The durable store is updated before React necessarily commits the
          // corresponding queued-turn state. A fast terminal notification can
          // therefore race this listener's render closure; resolve by stable
          // queue id from the store first so the UI cannot retain a dead chip.
          const queued =
            draftStore.getQueuedTurns(queueScopeKey).find(
              (candidate) =>
                candidate.queueEntryId === turnQueueRecord.queueEntryId,
            )
            ?? queuedTurns.find(
              (candidate) =>
                candidate.queueEntryId === turnQueueRecord.queueEntryId,
            );
          if (queued) {
            if (turnQueueRecord.status === "started" && turnQueueRecord.origin === "manual") {
              reportAcceptedReply(thread, turnQueueRecord.queueEntryId);
            }
            removeQueuedTurnInScope(queueScopeKey, queued);
          }
        }
        if (
          queueEventIsCurrentThread &&
          turnQueueRecord.status === "started" &&
          typeof turnQueueRecord.turnId === "string"
        ) {
          if (updateActiveTurnId(turnQueueRecord.turnId)) {
            props.onActiveTurnIdChange?.(turnQueueRecord.turnId);
            props.onPendingStatusChange?.("Thinking");
          }
        }
        if (
          turnQueueRecord.status === "terminal" ||
          turnQueueRecord.status === "failed" ||
          turnQueueRecord.status === "cancelled"
        ) {
          globalQueuedTurnReleaseScopeKeys.delete(queueScopeKey);
          if (
            queueEventIsCurrentThread &&
            !activeTurnIdRef.current &&
            (turnQueueRecord.status === "failed" ||
              turnQueueRecord.status === "cancelled")
          ) {
            if (activeOptimisticMessageId) {
              props.removeOptimisticMessage?.(activeOptimisticMessageId);
            }
            props.onPendingStatusChange?.(undefined);
            updateSending(false);
            setInterrupting(false);
            setSteering(false);
            setActiveOptimisticMessageId(undefined);
            setSendError(
              typeof turnQueueRecord.errorMessage === "string"
                ? turnQueueRecord.errorMessage
                : turnQueueRecord.status === "cancelled"
                  ? "Queued turn was cancelled before it started."
                  : "Queued turn failed before it started."
            );
          }
        }
      }

      if (!agentEventMatchesThread(event, thread, notificationThreadId)) {
        return;
      }

      const completedItemRecord =
        event.notification.method === "item/completed" &&
        typeof event.notification.params.item === "object" &&
        event.notification.params.item !== null
          ? (event.notification.params.item as { type?: unknown })
          : undefined;
      const completedItemTurnId =
        event.notification.method === "item/completed" &&
        typeof event.notification.params.turnId === "string"
          ? event.notification.params.turnId
          : undefined;
      if (
        completedItemRecord?.type === "enteredReviewMode" &&
        completedItemTurnId
      ) {
        // Reviews started outside this Composer (for example from a bound
        // messaging conversation) do not pass through submitReviewCommand,
        // so claim their review turn from the first review-mode item. Codex
        // can follow it with a mismatched turn/started id that never receives
        // a terminal event; retaining the review id keeps Stop and completion
        // handling wired to the lifecycle that actually finishes.
        updateActiveTurnId(completedItemTurnId, { review: true });
        props.onActiveTurnIdChange?.(completedItemTurnId);
        props.onPendingStatusChange?.("Reviewing");
      }

      if (
        (
          pendingSteer?.status === "steering"
          || pendingSteer?.status === "queued"
        )
        && event.notification.method === "item/completed"
        && notificationIncludesDraftContent(event.notification.params, pendingSteer)
      ) {
        if (steeringRequestIdRef.current === pendingSteer.id) {
          steeringRequestIdRef.current = undefined;
        }
        setPendingSteer(undefined);
        setSteering(false);
        props.onPendingStatusChange?.("Thinking");
      }

      if (
        event.notification.method === "turn/started" &&
        typeof startedTurnId === "string"
      ) {
        if (
          activeReviewTurnIdRef.current &&
          startedTurnId !== activeReviewTurnIdRef.current
        ) {
          // Codex reviews can surface a separate turn/started id while all
          // review items and the terminal event stay on review/start's turn.
          // Keep Stop/active-turn wiring pointed at the real review turn.
          return;
        }
        if (!updateActiveTurnId(startedTurnId)) return;
        confirmedActiveTurnIdRef.current = startedTurnId;
        props.onActiveTurnIdChange?.(startedTurnId);
      }

      if (
        event.notification.method === "turn/completed" ||
        event.notification.method === "turn/failed" ||
        event.notification.method === "turn/cancelled"
      ) {
        const terminalTurnId =
          typeof event.notification.params.turnId === "string"
            ? event.notification.params.turnId
            : undefined;
        for (const turnId of [terminalTurnId, event.relatedReviewTurnId]) {
          if (turnId) terminalTurnKeysRef.current.add(`${composerScopeKey}:${turnId}`);
        }
        const activeTurnId = activeTurnIdRef.current;
        if (activeTurnId && terminalTurnId
          && terminalTurnId !== activeTurnId && event.relatedReviewTurnId !== activeTurnId) return;

        if (
          activeOptimisticMessageId &&
          (event.notification.method === "turn/failed" ||
            event.notification.method === "turn/cancelled")
        ) {
          props.removeOptimisticMessage?.(activeOptimisticMessageId);
        }
        const providerQueuedSteer = pendingSteer?.status === "queued";
        props.onPendingStatusChange?.(
          providerQueuedSteer ? "Queued" : undefined,
        );
        if (activeTurnId) {
          globalQueuedTurnReleaseScopeKeys.delete(composerScopeKey);
        }
        updateSending(false);
        setInterrupting(false);
        setSteering(false);
        steeringRequestIdRef.current = undefined;
        if (pendingSteer?.status === "pending") {
          void submitPendingSteer(
            pendingSteer,
            pendingSteer.expectedTurnId,
            composerScopeKey,
          );
        }
        if (!providerQueuedSteer) {
          setPendingSteer(undefined);
        }
        updateActiveTurnId(undefined);
        props.onActiveTurnIdChange?.(undefined);
        setActiveOptimisticMessageId(undefined);
        return;
      }

      if (
        event.notification.method === "thread/status/changed" &&
        statusRecord?.type === "idle"
      ) {
        if (
          inFlightReviewSubmissionRef.current?.scopeKey === composerScopeKey ||
          (activeReviewTurnIdRef.current &&
            activeTurnIdRef.current === activeReviewTurnIdRef.current)
        ) {
          return;
        }
        if (
          activeTurnIdRef.current &&
          activeTurnIdRef.current === confirmedActiveTurnIdRef.current
        ) {
          return;
        }
        const providerQueuedSteer = pendingSteer?.status === "queued";
        props.onPendingStatusChange?.(
          providerQueuedSteer ? "Queued" : undefined,
        );
        updateSending(false);
        setInterrupting(false);
        setSteering(false);
        steeringRequestIdRef.current = undefined;
        if (!providerQueuedSteer) {
          setPendingSteer(undefined);
        }
        updateActiveTurnId(undefined);
        props.onActiveTurnIdChange?.(undefined);
        setActiveOptimisticMessageId(undefined);
      }
    });
  }, [
    activeOptimisticMessageId,
    props.desktopApi,
    props.onActiveTurnIdChange,
    props.onPendingStatusChange,
    props.removeOptimisticMessage,
    props.thread,
    pendingSteer,
    queuedTurn,
    reportAcceptedReply,
  ]);

  useEffect(() => {
    if (
      !launchpad
      || !props.onUpdateLaunchpad
      || getEditableLaunchpadDirectoryKey(composerScopeKey) !== launchpad.directoryKey
    ) {
      return;
    }

    const editorDocumentChanged =
      JSON.stringify(launchpad.editorDocument) !== JSON.stringify(editorDocument);
    if (canonicalDraft === launchpad.prompt && !editorDocumentChanged) {
      return;
    }

    const timeout = window.setTimeout(() => {
      if (launchpadMaterializingRef.current
        || resolveLaunchpadComposerScope(draftStore, composerScopeKey) !== composerScopeKey) {
        return;
      }

      void props.onUpdateLaunchpad?.(launchpad.directoryKey, {
        imageAttachments: imageAttachments.length > 0 ? imageAttachments : undefined,
        fileAttachments: fileAttachments.length > 0 ? fileAttachments : undefined,
        prompt: canonicalDraft,
        editorDocument: editorDocument as Record<string, unknown> | undefined,
      }, { owner: getEditableLaunchpadOwner(composerScopeKey) });
    }, 250);

    return () => {
      window.clearTimeout(timeout);
    };
  }, [
    canonicalDraft,
    composerScopeKey,
    editorDocument,
    imageAttachments,
    fileAttachments,
    launchpad,
    props.onUpdateLaunchpad,
  ]);

  const { confirmSend: confirmTokenMiserSend, sendHeld: tokenMiserSendHeld, card: tokenMiserConsentCard } =
    useTokenMiserComposerConsent(
      props, composerScopeKey, filesystemFederationTarget, latestDraftSnapshotRef, draftStore, isLiveComposerScope,
      (send, release) => {
        if (props.disabled || props.composerCovered || shouldQueueThreadSubmit()
            || props.launchpadMaterializing || sendingRef.current
            || turnPayloadPreparationInFlightRef.current || sendPreparationRef.current) {
          setSendError("Wait for the current work to finish before sending this draft.");
          return;
        }
        if (!release()) return;
        if (send.kind === "review") {
          void submitReviewCommand(send.command, { tokenMiserDecisionMade: true });
        } else {
          void submitTurnRef.current("default", { tokenMiserDecisionMade: true });
        }
      },
    );

  const submitReviewCommand = async (reviewCommand: {
    cwd?: string;
    displayText: string;
    runMode?: ReviewRunMode;
    afterReview?: ReviewAfterAction;
    continuation?: string;
    codeReviewLevel?: ClaudeCodeReviewLevel;
    target: AppServerReviewTarget;
    reviewer?: ReviewerSettings;
  }, options?: {
    queueClaimed?: boolean;
    queued?: QueuedTurnDraft;
    tokenMiserDecisionMade?: boolean;
  }): Promise<void> => {
    if (!options?.queued && !options?.tokenMiserDecisionMade && tokenMiserSendHeld()) return;
    const submissionKey = reviewSubmissionKey(reviewCommand);
    if (
      sendingRef.current &&
      inFlightReviewSubmissionRef.current?.scopeKey === composerScopeKey &&
      inFlightReviewSubmissionRef.current.key === submissionKey
    ) {
      restoreQueuedTurnIfClaimed(options?.queued, options?.queueClaimed);
      releaseQueuedTurnScopeLockIfClaimed(options?.queued, options?.queueClaimed);
      return;
    }
    if (props.disabled) {
      restoreQueuedTurnIfClaimed(options?.queued, options?.queueClaimed);
      releaseQueuedTurnScopeLockIfClaimed(options?.queued, options?.queueClaimed);
      return;
    }
    if (!supportsReview) {
      restoreQueuedTurnIfClaimed(options?.queued, options?.queueClaimed);
      releaseQueuedTurnScopeLockIfClaimed(options?.queued, options?.queueClaimed);
      setSendError("Selected backend does not support reviews.");
      return;
    }
    if (!options?.queued && imageAttachments.length > 0) {
      setSendError("/review does not accept image attachments.");
      return;
    }
    if (
      !options?.queued &&
      reviewWorkspaceSelectionRequired &&
      !reviewCommand.cwd
    ) {
      setReviewConfig(
        createReviewConfig({
          directory: props.directory,
          reviewCommand,
          thread: props.thread,
        })
      );
      setSendError("Choose a project to review.");
      return;
    }
    if (!options?.queued && (
      (props.launchpad && (props.launchpadMaterializing || sendingRef.current))
      || shouldQueueThreadSubmit()
    )) {
      await queueReviewCommand(reviewCommand);
      return;
    }

    setSendError(undefined);
    // Claude Code reviews its own thread, so it names no reviewer.
    const claudeCodeReview = reviewCommand.runMode === "claude-code-review";
    const reviewerResolved = Boolean(reviewCommand.reviewer || options?.tokenMiserDecisionMade);
    const pickedReviewer = claudeCodeReview
      ? undefined
      : reviewerResolved ? reviewCommand.reviewer : reviewConfig?.reviewer;
    // A thread whose provider cannot review sends the row's default reviewer;
    // omitting it would ask the thread's own provider to review.
    const submittedReviewer: ReviewerSettings | undefined =
      pickedReviewer
      ?? (!reviewerResolved && reviewerSelection.fallback && reviewerSelection.backend
        ? { backend: reviewerSelection.backend }
        : undefined);
    // Queued and held reviewers carry resolved values; only the live panel
    // needs its chips resolved against the picked provider's catalog.
    const submittedModel = reviewerResolved
      ? reviewCommand.reviewer?.model
      : reviewerSelection.model?.id;
    const submittedReasoningEffort = reviewerResolved
      ? reviewCommand.reviewer?.reasoningEffort
      : reviewerSelection.reasoningEffort;
    // Only a choice made for this review is sent; the owner inherits the rest.
    const submittedCyberProgram = submittedReviewer?.cyberAccessProgram;
    const hookDecision = options?.queued || options?.tokenMiserDecisionMade
      ? undefined : confirmTokenMiserSend({
        kind: "review",
        command: {
          ...reviewCommand,
          reviewer: submittedReviewer ? {
            ...submittedReviewer,
            model: submittedModel,
            reasoningEffort: submittedReasoningEffort,
          } : undefined,
        },
      });
    if (hookDecision && !await hookDecision) return;

    const submission = { key: submissionKey, scopeKey: composerScopeKey };
    inFlightReviewSubmissionRef.current = submission;
    const clearReviewSubmission = () => {
      if (inFlightReviewSubmissionRef.current === submission) {
        inFlightReviewSubmissionRef.current = undefined;
      }
    };
    updateSending(true);
    props.onPendingStatusChange?.("Reviewing");

    if (props.launchpad && props.onMaterializeLaunchpad) {
      const submittedScopeKey = composerScopeKey;
      const submittedSnapshot = beginLaunchpadSubmission(submittedScopeKey);
      props.onPendingStatusChange?.(
        props.launchpad.codexEnvironmentId &&
          selectedCodexEnvironment?.setupScript
          ? "Running environment setup"
          : "Reviewing",
      );
      try {
        await props.onMaterializeLaunchpad(
          props.launchpad.directoryKey,
          undefined,
          undefined,
          reviewCommand.target,
          // No turn payload is built for a review materialize, so append
          // the file references by hand — a dropped file inside a tracked
          // repo should still link that repo to the new thread.
          listDraftReferencedDirectories(
            appendFileReferenceMarkdown(canonicalDraft, fileAttachments),
            skillTokens,
          )
            .map((directory) => directory.path)
            .filter((path): path is string => Boolean(path))
        );
        setReviewConfig(undefined);
      } catch (error) {
        restoreFailedLaunchpadDraft(error, submittedScopeKey, submittedSnapshot);
        props.onPendingStatusChange?.(undefined);
        restoreQueuedTurnIfClaimed(options?.queued, options?.queueClaimed);
        releaseQueuedTurnScopeLockIfClaimed(options?.queued, options?.queueClaimed);
        if (!(error instanceof LaunchpadFirstTurnError)) {
          setSendError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        clearReviewSubmission();
        updateSending(false);
      }
      return;
    }

    if (!props.thread || !props.desktopApi?.startReview) {
      clearReviewSubmission();
      props.onPendingStatusChange?.(undefined);
      updateSending(false);
      restoreQueuedTurnIfClaimed(options?.queued, options?.queueClaimed);
      releaseQueuedTurnScopeLockIfClaimed(options?.queued, options?.queueClaimed);
      return;
    }

    const optimisticReviewId = props.addOptimisticReviewEntry?.(
      reviewCommand.displayText
    );
    setActiveOptimisticMessageId(optimisticReviewId);
    const submittedScopeKey = composerScopeKey;
    const submittedSnapshot = latestDraftSnapshotRef.current.snapshot;
    const submittedReviewRequestId = reviewConfig?.reviewRequestId ?? props.reviewRequest?.id;
    const submittedReviewConfig = reviewConfig;
    if (!options?.queued) {
      resetComposerDraftAndState(submittedScopeKey);
      setReviewConfig(undefined);
    }
    const releaseReviewReservation = props.beginReviewSubmission?.();
    try {
      const response = await props.desktopApi.startReview({
        backend: props.thread.source,
        federationTarget: props.thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: props.thread.id,
        target: reviewCommand.target,
        delivery: "inline",
        ...(reviewCommand.runMode ? { runMode: reviewCommand.runMode } : {}),
        ...(reviewCommand.afterReview ? { afterReview: reviewCommand.afterReview } : {}),
        ...(reviewCommand.continuation ? { continuation: reviewCommand.continuation } : {}),
        ...(reviewCommand.cwd ? { cwd: reviewCommand.cwd } : {}),
        ...(claudeCodeReview
          ? reviewCommand.codeReviewLevel ? { reasoningEffort: reviewCommand.codeReviewLevel } : {}
          : submittedReviewer
          ? {
              reviewBackend: submittedReviewer.backend,
              ...(submittedModel ? { model: submittedModel } : {}),
              ...(submittedReasoningEffort
                ? { reasoningEffort: submittedReasoningEffort }
                : {}),
              ...(submittedCyberProgram ? { cyberAccessProgram: submittedCyberProgram } : {}),
            }
          : {
              ...(selectedModelOption?.id
                ? { model: selectedModelOption.id }
                : {}),
              ...(supportsReasoning && selectedReasoningEffort
                ? { reasoningEffort: selectedReasoningEffort }
                : {}),
              ...(selectedServiceTier
                ? { serviceTier: selectedServiceTier }
                : {}),
              ...(props.thread.source === "codex" && supportsFast
                ? { fastMode: Boolean(currentSettings?.fastMode) }
                : {}),
            }),
      });
      // Claude publishes the /code-review user message when it accepts the
      // turn. It has no review-start item to replace the temporary header.
      if (optimisticReviewId) {
        if (claudeCodeReview) {
          props.removeOptimisticMessage?.(optimisticReviewId);
        } else {
          props.bindOptimisticReviewEntryToTurn?.(optimisticReviewId, response.turnId);
        }
      }
      if (pickedReviewer) {
        // Only an explicit pick is worth replaying; recording inherited
        // settings would push real picks off the list.
        void props.desktopApi?.recordModelSettingsRecent?.({
          ...(props.thread.federation?.ref.target ?? rendererFederationTarget
            ? {
                federationTarget:
                  props.thread.federation?.ref.target ?? rendererFederationTarget,
              }
            : {}),
          scope: "review",
          recent: {
            backend: pickedReviewer.backend,
            ...(submittedModel ? { model: submittedModel } : {}),
            ...(submittedReasoningEffort
              ? { reasoningEffort: submittedReasoningEffort }
              : {}),
          },
        })?.catch(() => undefined);
      }
      props.onReviewStarted?.(threadSummaryIdentityKey(props.thread), submittedReviewRequestId);
      if (activeComposerScopeKeyRef.current === submittedScopeKey) {
        if (updateActiveTurnId(response.turnId, { review: true, scopeKey: submittedScopeKey })) {
          props.onActiveTurnIdChange?.(response.turnId);
        }
      } else if (!terminalTurnKeysRef.current.has(`${submittedScopeKey}:${response.turnId}`)) {
        props.onActiveTurnIdChange?.(response.turnId);
      }
      if (options?.queued) {
        if (!options.queueClaimed) {
          removeQueuedTurnInScope(submittedScopeKey, options.queued);
        }
      } else if (submittedSnapshot.draft.trim() !== "/review") {
        recordComposerDraftHistory(
          submittedScopeKey,
          submittedSnapshot,
          "sent",
        );
      }
    } catch (error) {
      if (optimisticReviewId) {
        props.removeOptimisticMessage?.(optimisticReviewId);
      }
      if (!options?.queued) {
        if (restoreRejectedReviewDraft(submittedScopeKey, submittedSnapshot)) {
          setReviewConfig(submittedReviewConfig ?? createReviewConfig({
            directory: props.directory,
            reviewCommand,
            thread: props.thread,
          }));
        }
      }
      const message = error instanceof Error ? error.message : String(error);
      props.onActiveTurnIdChange?.(undefined, { onlyIfUnconfirmed: true, clearPendingStatus: true });
      if (activeComposerScopeKeyRef.current === submittedScopeKey) {
        updateSending(false);
        setInterrupting(false);
        if (!confirmedActiveTurnIdRef.current) {
          updateActiveTurnId(undefined, { scopeKey: submittedScopeKey });
        }
        setSendError(message);
      }
      restoreQueuedTurnIfClaimed(options?.queued, options?.queueClaimed, submittedScopeKey);
      releaseQueuedTurnScopeLockIfClaimed(options?.queued, options?.queueClaimed);
      showComposerNotice({
        title: "Review failed to start",
        message,
        tone: "error",
      });
    } finally {
      clearReviewSubmission();
      releaseReviewReservation?.();
    }
  };

  const submitCompactThread = async (): Promise<void> => {
    if (props.disabled) {
      return;
    }
    if (!supportsCompactCommand) {
      setSendError("Selected backend does not support compaction.");
      return;
    }
    if (imageAttachments.length > 0 || fileAttachments.length > 0) {
      setSendError("/compact does not accept attachments.");
      return;
    }
    if (shouldQueueThreadSubmit()) {
      setSendError("Cannot compact while a turn is in progress.");
      return;
    }
    if (!props.thread || !props.desktopApi?.compactThread) {
      setSendError("Compaction is not available for this thread.");
      return;
    }

    setSendError(undefined);
    updateSending(true);
    props.onPendingStatusChange?.("Compacting");
    const submittedScopeKey = composerScopeKey;
    const submittedSnapshot = latestDraftSnapshotRef.current.snapshot;
    const emptySnapshot: ComposerDraftSnapshot = {
      draft: "",
      editorDocument: undefined,
      imageAttachments: [],
      fileAttachments: [],
      skillTokens: [],
    };
    clearComposerDraftSnapshot(submittedScopeKey);
    latestDraftSnapshotRef.current = {
      scopeKey: submittedScopeKey,
      snapshot: emptySnapshot,
    };
    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: "",
      expectedSkillTokensSignature: getComposerSkillTokensSignature([]),
      staleDraft: submittedSnapshot.draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(
        submittedSnapshot.skillTokens,
      ),
    };
    flushSync(() => {
      clearComposerDraft();
      setImageAttachments([]);
      setFileAttachments([]);
      setReviewConfig(undefined);
    });

    try {
      const response = await props.desktopApi.compactThread({
        backend: props.thread.source,
        federationTarget: props.thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: props.thread.id,
      });
      if (activeComposerScopeKeyRef.current === submittedScopeKey) {
        if (updateActiveTurnId(response.turnId, { scopeKey: submittedScopeKey })) {
          props.onActiveTurnIdChange?.(response.turnId);
        }
      } else if (!terminalTurnKeysRef.current.has(`${submittedScopeKey}:${response.turnId}`)) {
        props.onActiveTurnIdChange?.(response.turnId);
      }
      recordComposerDraftHistory(
        submittedScopeKey,
        submittedSnapshot,
        "sent",
      );
    } catch (error) {
      saveComposerDraftSnapshot(submittedScopeKey, submittedSnapshot);
      props.onActiveTurnIdChange?.(undefined, { onlyIfUnconfirmed: true, clearPendingStatus: true });
      if (activeComposerScopeKeyRef.current === submittedScopeKey) {
        latestDraftSnapshotRef.current = {
          scopeKey: submittedScopeKey,
          snapshot: submittedSnapshot,
        };
        setDraft(submittedSnapshot.draft);
        setEditorDocument(submittedSnapshot.editorDocument);
        setImageAttachments(submittedSnapshot.imageAttachments);
        setFileAttachments(submittedSnapshot.fileAttachments ?? []);
        setSkillTokens(submittedSnapshot.skillTokens);
        updateSending(false);
        setInterrupting(false);
        if (!confirmedActiveTurnIdRef.current) {
          updateActiveTurnId(undefined, { scopeKey: submittedScopeKey });
        }
        setSendError(error instanceof Error ? error.message : String(error));
      }
    }
  };

  const submitForkCommand = async (command: ComposerForkCommand): Promise<void> => {
    if (props.disabled || forkSubmissionInFlightRef.current) return;
    if (command.error) {
      setSendError(command.error);
      return;
    }
    if (imageAttachments.length > 0 || fileAttachments.length > 0 || skillTokens.length > 0) {
      setSendError("/fork does not accept attachments or skill references.");
      return;
    }
    const thread = props.thread;
    const action = command.noHistory ? props.onCreateSubthread : props.onForkThread;
    if (!thread || isLaunchpad || !action) {
      setSendError("/fork is only available in an existing thread.");
      return;
    }
    if (!command.noHistory && !supportsForkCommand) {
      setSendError("This provider cannot fork history. Use /fork --no-history to start a sub-thread.");
      return;
    }

    const submittedScopeKey = composerScopeKey;
    const submittedSnapshot = latestDraftSnapshotRef.current.snapshot;
    forkSubmissionInFlightRef.current = true;
    setForkingScopeKey(submittedScopeKey);
    setSendError(undefined);
    try {
      const mode: ThreadWorkspaceMode = command.worktree === "new"
        ? "new-worktree"
        : thread.linkedDirectories.some((directory) => directory.kind === "worktree")
          ? "same-worktree"
          : "local";
      if (mode === "new-worktree"
        && !(await props.readThreadWorktreeAvailability?.(thread))?.available) {
        if (latestDraftSnapshotRef.current.scopeKey === submittedScopeKey) {
          setSendError("This thread cannot create a new worktree. Use /fork --wt same.");
        }
        return;
      }
      if (!await action(thread, mode)) return;
      recordComposerDraftHistory(submittedScopeKey, submittedSnapshot, "sent");
      // Navigation may already have selected the child; clear only the source draft.
      if (latestDraftSnapshotRef.current.scopeKey === submittedScopeKey) {
        resetComposerDraftAndState(submittedScopeKey);
      } else {
        clearComposerDraftSnapshot(submittedScopeKey);
      }
    } catch (error) {
      if (latestDraftSnapshotRef.current.scopeKey === submittedScopeKey) {
        setSendError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      forkSubmissionInFlightRef.current = false;
      setForkingScopeKey(undefined);
    }
  };

  const showMcpInventory = (detail: CodexMcpInventoryDetail): void => {
    if (imageAttachments.length > 0 || fileAttachments.length > 0) {
      setSendError("/mcp does not accept attachments.");
      return;
    }
    if (!supportsMcpInventory || !props.onShowMcpInventory) {
      setSendError("MCP inventory is not available for this thread.");
      return;
    }

    consumeLocalCommandDraft();
    props.onShowMcpInventory(detail);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  /** Lock this thread from `/lock [note]`; the draft clears once it holds. */
  const lockThreadFromCommand = async (note: string): Promise<void> => {
    if (imageAttachments.length > 0 || fileAttachments.length > 0) {
      setSendError("/lock does not accept attachments.");
      return;
    }
    if (!props.onLockThread) {
      setSendError("Locking is not available for this thread.");
      return;
    }
    const submittedScopeKey = composerScopeKey;
    const submittedSnapshot = latestDraftSnapshotRef.current.snapshot;
    try {
      await props.onLockThread(note);
    } catch (error) {
      if (activeComposerScopeKeyRef.current === submittedScopeKey) {
        setSendError(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    // Cleared only after the lock holds: a refused lock keeps the note to
    // retry, and a held one must not reappear as a draft after unlock.
    if (activeComposerScopeKeyRef.current === submittedScopeKey) {
      consumeLocalCommandDraft();
    } else {
      clearComposerDraftSnapshot(submittedScopeKey);
      recordComposerDraftHistory(submittedScopeKey, submittedSnapshot, "sent");
    }
  };

  /** Clears a local command's draft and records it in draft history as sent. */
  const consumeLocalCommandDraft = (): void => {
    const submittedScopeKey = composerScopeKey;
    const submittedSnapshot = latestDraftSnapshotRef.current.snapshot;
    const emptySnapshot = createEmptyComposerDraftSnapshot();
    clearComposerDraftSnapshot(submittedScopeKey);
    latestDraftSnapshotRef.current = {
      scopeKey: submittedScopeKey,
      snapshot: emptySnapshot,
    };
    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: "",
      expectedSkillTokensSignature: getComposerSkillTokensSignature([]),
      staleDraft: submittedSnapshot.draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(
        submittedSnapshot.skillTokens,
      ),
    };
    flushSync(() => {
      clearComposerDraft();
      setImageAttachments([]);
      setFileAttachments([]);
      setReviewConfig(undefined);
    });
    setSendError(undefined);
    recordComposerDraftHistory(submittedScopeKey, submittedSnapshot, "sent");
  };

  /**
   * Read the owning instance's reviewer history. Owner-scoped because a
   * combination remembered here would name a model the owner's catalog may not
   * have — the picker and its history have to come from one catalog.
   */
  const refreshReviewerRecents = async (): Promise<void> => {
    const federationTarget =
      props.thread?.federation?.ref.target ?? rendererFederationTarget;
    const requestedAuthorityKey = reviewerAuthorityKey;
    // Clear first so a slow response cannot leave the previous owner's
    // history on screen while the new one loads.
    setReviewerRecentsState({
      authorityKey: requestedAuthorityKey,
      recents: [],
    });
    try {
      const response = await props.desktopApi?.listModelSettingsRecents?.({
        ...(federationTarget ? { federationTarget } : {}),
        scope: "review",
      });
      if (reviewerAuthorityKeyRef.current !== requestedAuthorityKey) {
        return;
      }
      setReviewerRecentsState({
        authorityKey: requestedAuthorityKey,
        recents: response?.recents ?? [],
      });
    } catch {
      if (reviewerAuthorityKeyRef.current !== requestedAuthorityKey) {
        return;
      }
      setReviewerRecentsState({
        authorityKey: requestedAuthorityKey,
        recents: [],
      });
    }
  };

  const reviewRequestFields = (
    request: NonNullable<ComposerProps["reviewRequest"]>,
  ): Pick<ReviewConfigState, "reviewRequestId" | "reviewTodo" | "reviewTodoTitle"> => ({
    reviewRequestId: request.id,
    reviewTodo: request.todo,
    reviewTodoTitle: request.todo ? request.todoTitle : undefined,
  });

  // A card that names its PR gets that PR alone, in the project that owns
  // it. The checkout does not decide: a PR target reviews the published
  // head. A PR the thread no longer has leaves the panel's own choice.
  const withRequestedReviewPullRequest = (
    config: ReviewConfigState,
    pullRequestUrl: string | undefined,
  ): ReviewConfigState => {
    if (!pullRequestUrl) return config;
    const wanted = normalizePullRequestUrl(pullRequestUrl).toLowerCase();
    const option = reviewPullRequestOptions.find((candidate) =>
      normalizePullRequestUrl(candidate.pr.url).toLowerCase() === wanted
    );
    return option
      ? selectReviewPullRequests({ ...config, target: "pullRequest" }, [option.pr.url])
      : config;
  };

  const enterReviewComposer = (request?: ComposerProps["reviewRequest"]): void => {
    const remaining = withoutReviewPlaceholder(latestDraftSnapshotRef.current.snapshot);
    if (hasComposerDraftContent(remaining)) {
      saveComposerDraftSnapshot(composerScopeKey, remaining);
    } else {
      clearComposerDraftSnapshot(composerScopeKey);
    }
    const config: ReviewConfigState = {
      ...createReviewConfig({
        directory: props.directory,
        thread: props.thread,
      }),
      ...(request ? reviewRequestFields(request) : {}),
    };
    setReviewConfig(withRequestedReviewPullRequest(config, request?.pullRequest));
    if (request?.todo) setReviewPanelArrival((current) => current + 1);
    void refreshReviewerRecents();
    updateVisibleDraft("/review");
    setDismissedAutocompleteKey(autocompleteKey);
    setActiveSkillIndex(0);
    setSelectedSlashId(undefined);
    setSendError(undefined);
  };

  const exitReviewComposer = (): void => {
    setReviewConfig(undefined);
    setScheduledDraftSendAt(undefined);
    setScheduleArmed(true);
    const remaining = discardReviewPlaceholder(composerScopeKey, latestDraftSnapshotRef.current.snapshot);
    latestDraftSnapshotRef.current = { scopeKey: composerScopeKey, snapshot: remaining };
    updateVisibleDraft(remaining.draft, remaining.skillTokens);
    setSendError(undefined);
    focusOnNextFrameIfUnmoved(() => inputRef.current?.focus({ synchronous: true }));
  };

  const submitConfiguredReviewComposer = async (): Promise<void> => {
    await submitReviewConfig(reviewConfig);
  };

  // The review's own choice, else Settings -> General -> Reviews.
  const reviewWaitsAfter = (config: ReviewConfigState | undefined): boolean =>
    config?.waitAfterReview ?? props.reviewAutoFixDefault === false;

  const withDefaultReviewAfterAction = <
    T extends { displayText: string; target: AppServerReviewTarget; afterReview?: ReviewAfterAction },
  >(
    command: T,
  ): T & { afterReview?: ReviewAfterAction } =>
    command.afterReview || !reviewAutoFixSupported
      ? command
      : {
          ...command,
          afterReview: props.reviewAutoFixDefault === false ? "wait" : "auto-fix",
        };

  const submitReviewConfig = async (
    config: ReviewConfigState | undefined,
  ): Promise<void> => {
    const stepError = reviewNextStepError(reviewNextStepSupported, config?.nextStep);
    if (stepError) {
      setSendError(stepError);
      return;
    }
    // A checked PR this project can no longer review (detached while the
    // panel was open) is dropped rather than failing the rest: the list no
    // longer draws it, so the operator could not uncheck it.
    const availableUrls = config?.target === "pullRequest"
      ? (config.pullRequestUrls ?? []).filter((url) => reviewPullRequestOptions.some((option) =>
        option.pr.url === url && option.workspaces.includes(config.workspaceCwd ?? "")
      ))
      : [];
    if (config?.target === "pullRequest" && availableUrls.length === 0) {
      setSendError("Choose an attached pull request.");
      return;
    }
    const pullRequestBatch = availableUrls.length > 1;
    const pullRequestsTogether = pullRequestBatch && config?.pullRequestsTogether === true
      && reviewPullRequestSetSupported
      && availableUrls.length <= PULL_REQUEST_SET_MAX
      && reviewPullRequestsTogetherRuns(reviewerSelection.summary?.capabilities.reviewRunner === true);
    const pullRequestUrls = orderSelectedReviewPullRequestUrls(availableUrls, pullRequestsTogether);
    const configuredReviewCommand = buildConfiguredReviewCommand(
      config?.target === "pullRequest"
        ? { ...config, pullRequestUrls, pullRequestsTogether }
        : config,
    );
    if (!configuredReviewCommand) {
      return;
    }
    // Enter can select a PR, change its workspace, and submit before React
    // renders again. Resolve against the submitted config, not the old chips.
    const runModeDecision = props.thread ? resolveReviewRunMode({
      ownerSummary: reviewOwnerSummary,
      pullRequestSet: pullRequestsTogether,
      requestedRunMode: config?.runModeChosen ? config.runMode : undefined,
      reviewerChosen: Boolean(config?.reviewer),
      reviewerBackend: reviewerSelection.backend,
      reviewerSummary: reviewerSelection.summary,
      cyberAccessProgram: reviewerSelection.cyberAccessProgram,
      thread: props.thread,
      workspaceCwd: config?.workspaceCwd,
    }) : reviewRunModeDecision;
    if (runModeDecision.submissionUnavailable) {
      setSendError(
        runModeDecision.helpText
        ?? "A review subagent is unavailable for this reviewer.",
      );
      return;
    }
    const routedReviewCommand = {
      ...configuredReviewCommand,
      runMode: runModeDecision.explicitRunModeSupported
        ? runModeDecision.runMode : undefined,
      ...(runModeDecision.runMode === "claude-code-review"
        ? { codeReviewLevel: config?.codeReviewLevel ?? defaultCodeReviewLevel }
        : {}),
      // An owner that predates auto-fix gets no field, so it is never told a
      // choice it would ignore.
      // Fixes land in this one checkout, which is on at most one of a
      // batch's branches, so a batch never auto-fixes.
      ...(reviewAutoFixSupported
        ? {
            afterReview: reviewWaitsAfter(config) || pullRequestBatch
              ? "wait" as const
              : "auto-fix" as const,
          }
        : {}),
      // Each of several separate reviews would run the step again.
      ...(reviewNextStepSupported && config?.nextStep?.trim() && !(pullRequestBatch && !pullRequestsTogether)
        ? { continuation: config.nextStep.trim() }
        : {}),
    };
    if (pullRequestBatch && !pullRequestsTogether) {
      // One review per pull request, in list order. The owner's queue starts
      // the first when the thread is free and runs each of the rest after the
      // one before it; each is pinned to its own published head when queued.
      // The first request owns the review draft for the whole batch.
      const orderedUrls = pullRequestUrls;
      for (const [index, url] of orderedUrls.entries()) {
        const queued = await queueReviewCommand(
          {
            ...routedReviewCommand,
            target: { type: "pullRequest", url },
            displayText: `Review ${url}`,
          },
          { scheduledSendAt: futureScheduledDraftSendAt, batchContinuation: index > 0 },
        );
        if (typeof queued === "string") {
          // The panel closed when the first review queued, so name the
          // reviews that did not, or the batch reads as all queued.
          const unqueued = orderedUrls.slice(index).map((unqueuedUrl) => {
            const pr = reviewPullRequestOptions.find((option) => option.pr.url === unqueuedUrl)?.pr;
            return pr ? `#${pr.number}` : unqueuedUrl;
          });
          if (isLiveComposerScope(composerScopeKey)) {
            setSendError(`${queued} Not queued: ${unqueued.join(", ")}.`);
          }
          return;
        }
      }
      return;
    }
    if (futureScheduledDraftSendAt) {
      if (props.launchpad && !props.launchpadMaterializing && !sendingRef.current) {
        await scheduleLaunchpadMaterialization(
          futureScheduledDraftSendAt,
          routedReviewCommand.target,
        );
        return;
      }
      queueReviewCommand(routedReviewCommand, {
        scheduledSendAt: futureScheduledDraftSendAt,
      });
      return;
    }

    await submitReviewCommand(routedReviewCommand);
  };

  const focusReviewOption = (index: number): void => {
    focusOnNextFrameIfUnmoved(() => {
      reviewOptionRefs.current[index]?.focus();
    });
  };

  const focusReviewDetail = (target: ReviewTargetChoice): void => {
    focusOnNextFrameIfUnmoved(
      () => {
        if (target === "commit") {
          reviewCommitInputRef.current?.focus();
        } else if (target === "custom") {
          reviewCustomTextareaRef.current?.focus();
        } else if (target === "pullRequest") {
          reviewPullRequestInputRef.current?.focus();
        }
      },
      {
        // Selecting a new review target focuses its option button via effect
        // before this frame runs; still advance focus into the target's field.
        allowCurrent: (current) => current.getAttribute("data-review-target") === target,
      },
    );
  };

  const withReviewWorkspace = (
    config: ReviewConfigState,
    workspaceCwd: string | undefined,
  ): ReviewConfigState => {
    if (workspaceCwd === config.workspaceCwd) return config;
    const directory = findReviewDirectoryForWorkspace({
      directories: props.directories,
      directory: props.directory,
      thread: props.thread,
      workspaceCwd,
    });
    return {
      ...config,
      workspaceCwd,
      branch: buildReviewBranchOptions({
        directory,
        thread: reviewThreadForWorkspace({
          cwd: workspaceCwd,
          directory,
          thread: props.thread,
        }),
      })[0] ?? "main",
      branchSource: "auto",
    };
  };

  const selectReviewPullRequests = (
    config: ReviewConfigState,
    pullRequestUrls: string[],
  ): ReviewConfigState => {
    // The list follows one project once a PR is checked, so the first
    // checked PR's project is every checked PR's project.
    const option = reviewPullRequestOptions.find((candidate) => candidate.pr.url === pullRequestUrls[0]);
    const workspaceCwd = option?.workspaces.includes(config.workspaceCwd ?? "")
      ? config.workspaceCwd : option?.workspaces[0] ?? config.workspaceCwd;
    return { ...withReviewWorkspace(config, workspaceCwd), pullRequestUrls };
  };

  const getReviewConfigWithTarget = (
    target: ReviewTargetChoice,
    base?: ReviewConfigState,
  ): ReviewConfigState => {
    const current =
      base
      ?? reviewConfig
      ?? createReviewConfig({
        directory: props.directory,
        thread: props.thread,
      });
    if (target === "branch") {
      // Claude Code's Branch target starts on the checkout's own branch.
      const branch = props.thread?.observedGitBranch ?? props.thread?.gitBranch;
      return {
        ...current,
        target,
        ...(current.codeReviewBranch === undefined && branch ? { codeReviewBranch: branch } : {}),
      };
    }
    if (target !== "pullRequest") {
      return { ...current, target };
    }
    if (current.pullRequestUrls?.length) {
      return selectReviewPullRequests({ ...current, target }, current.pullRequestUrls);
    }
    // Reaching the PR target with nothing picked lands on the obvious
    // candidate rather than a disabled Start button. A project with no PR of
    // its own hands the target to the first project that has one.
    const workspaceOptions = reviewPullRequestOptionsForWorkspace(current.workspaceCwd);
    const candidates = workspaceOptions.length > 0
      ? workspaceOptions
      : reviewPullRequestOptions;
    const checkedOutUrl = reviewPullRequestState.checkedOut?.url;
    const pullRequestUrl =
      soleOpenReviewPullRequest(candidates.map((option) => option.pr))?.url
      ?? (checkedOutUrl && workspaceOptions.some((option) => option.pr.url === checkedOutUrl)
        ? checkedOutUrl
        : undefined)
      ?? (candidates.length === 1 ? candidates[0]?.pr.url : undefined);
    if (pullRequestUrl) {
      return selectReviewPullRequests({ ...current, target }, [pullRequestUrl]);
    }
    return withReviewWorkspace(
      { ...current, target },
      workspaceOptions.length > 0
        ? current.workspaceCwd
        : candidates[0]?.workspaces[0] ?? current.workspaceCwd,
    );
  };

  const selectReviewTarget = (
    target: ReviewTargetChoice,
    options?: { focusDetail?: boolean },
  ): void => {
    setReviewConfig((current) => getReviewConfigWithTarget(target, current));
    setSendError(undefined);
    if (options?.focusDetail) {
      focusReviewDetail(target);
    }
  };

  const submitFocusedReviewTarget = (
    target: ReviewTargetChoice,
  ): void => {
    const nextConfig = getReviewConfigWithTarget(target);
    setReviewConfig(nextConfig);
    setSendError(undefined);
    if (
      (target === "commit" && !nextConfig.commit.trim()) ||
      (target === "custom" && !nextConfig.customInstructions.trim()) ||
      (target === "pullRequest" && !nextConfig.pullRequestUrls?.length) ||
      (target === "branch" && !nextConfig.codeReviewBranch?.trim()) ||
      (target === "path" && !nextConfig.codeReviewPath?.trim())
    ) {
      focusReviewDetail(target);
      return;
    }
    void submitReviewConfig(nextConfig);
  };

  const handleReviewConfigKeyDown = (
    event: ReactKeyboardEvent<HTMLFieldSetElement>,
  ): void => {
    // Escape closes an input method's candidates before it closes the panel.
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }
    const targetElement =
      event.target instanceof HTMLElement ? event.target : undefined;
    if (targetElement?.closest(".composer-dropdown--open")) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    exitReviewComposer();
  };

  const handleReviewOptionKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      submitFocusedReviewTarget(reviewTargetOptions[index]!.target);
      return;
    }
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const direction = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex =
      (index + direction + reviewTargetOptions.length) %
      reviewTargetOptions.length;
    selectReviewTarget(reviewTargetOptions[nextIndex]!.target);
    focusReviewOption(nextIndex);
  };

  const buildTurnPayload = (
    textDraft: string,
    attachments: ComposerImageAttachment[],
    fileRefs: ComposerFileAttachment[],
    fileSkillTokens: ComposerSkillToken[] = [],
  ): ComposerTurnPayload | Promise<ComposerTurnPayload> => {
    // Text-only pasted/restored `[@label](path)` links do not have a prior
    // in-memory token, so hydrate their explicit reference form here too.
    // This keeps a fast Start/Send from bypassing the same inspection that
    // normally runs as the Composer paints its chips.
    const hydratedReferenceTokens = hydrateComposerDraft(
      textDraft,
      props.skills,
      threadLinks,
      pullRequestLinks,
    ).skillTokens;
    const localReferenceTokens = [
      ...fileSkillTokens,
      ...hydratedReferenceTokens,
    ];
    const inspection = inspectExplicitReferencePaths(
      listExplicitComposerReferencePaths(fileRefs, localReferenceTokens),
    );
    const build = (
      resolvedInspection: ComposerReferenceInspection,
      resolvedText: string,
    ): ComposerTurnPayload => {
      // Explicit chips already carry their path. A remaining bare label must
      // never silently choose one of several projects at Send.
      const sharedNames = findSharedSkillNames(props.skills);
      const turnSkills = listMentionedSkills(resolvedText, props.skills).filter(({ name }) =>
        !hiddenSkills.has(name) && !isSharedSkillName(sharedNames, name));
      // File-reference pills ride the outgoing text as `[@label](~/path)`
      // markdown appended after the typed draft — part of BOTH the display
      // text and the text input item, so the agent and the transcript see
      // the same message.
      const displayText = appendFileReferenceMarkdown(
        hydrateSkillLabelsWithMarkdown(resolvedText.trim(), turnSkills, { preserveCode: true }),
        fileRefs,
      );
      const imageParts = attachments.map((attachment, index) => ({
        type: "image" as const,
        url: attachment.url,
        alt: formatPastedImageAlt(attachment, index),
      }));
      const input = mergeDerivedLocalFileInputs([
        ...(displayText ? [{ type: "text" as const, text: displayText }] : []),
        ...attachments.map((attachment) => attachment.originalInput ?? ({
          type: "image" as const,
          name: attachment.name,
          url: attachment.url,
        })),
        ...fileRefs.flatMap((attachment) => attachment.originalInput ? [attachment.originalInput] : []),
      ], buildLocalFileInputs(
        fileRefs,
        localReferenceTokens,
        resolvedInspection.filePaths,
      ));

      return { displayText, imageParts, input };
    };
    const resolvedText = resolveComposerThreadDestinations(textDraft, threadLinks);
    if (isPromiseLike(inspection) || isPromiseLike(resolvedText)) {
      return Promise.all([inspection, resolvedText]).then(([files, text]) => build(files, text));
    }
    return build(inspection, resolvedText);
  };

  const buildQueuedTurnPayload = (
    queued: QueuedTurnDraft,
  ): ComposerTurnPayload | Promise<ComposerTurnPayload> => {
    const payload = buildTurnPayload(
      queued.text,
      queued.imageAttachments,
      queued.fileAttachments,
    );
    const merge = (derived: ComposerTurnPayload): ComposerTurnPayload => ({
      ...derived,
      input: mergeDerivedLocalFileInputs(queued.input, derived.input),
    });
    return isPromiseLike(payload) ? payload.then(merge) : merge(payload);
  };

  const prepareThreadTurnPayload = async (
    payloadOrPromise: ComposerTurnPayload | Promise<ComposerTurnPayload>,
    options?: { restoreComposerFocus?: boolean },
  ): Promise<ComposerTurnPayload | undefined> => {
    // Nothing has been sent yet. Keep the draft in place while remote file
    // inspection and the branch check run. Cancellation abandons this attempt
    // without waiting for the remote read or letting its result send later.
    const preparation = new AbortController();
    const preparationScopeKey = composerScopeKey;
    const preparationFocusedElement = options?.restoreComposerFocus
      ? document.activeElement
      : undefined;
    let pointerInteractionDuringPreparation = false;
    const recordPointerInteraction = (): void => {
      pointerInteractionDuringPreparation = true;
    };
    if (options?.restoreComposerFocus) {
      document.addEventListener("pointerdown", recordPointerInteraction, true);
    }
    sendPreparationRef.current = preparation;
    setPreparingSend(true);
    updateSending(true);
    dismissAutocomplete();
    const cancelled = new Promise<undefined>((resolve) => {
      preparation.signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
    try {
      const payload = await Promise.race([
        (async () => {
          const prepared = await payloadOrPromise;
          if (preparation.signal.aborted || prepared.input.length === 0) return;
          if (props.onBeforeStartTurn && !(await props.onBeforeStartTurn(preparation.signal))) return;
          return prepared;
        })(),
        cancelled,
      ]);
      if (preparation.signal.aborted) return;
      if (!payload) updateSending(false);
      return payload;
    } catch (error) {
      if (sendPreparationRef.current === preparation) {
        updateSending(false);
        setSendError(error instanceof Error ? error.message : String(error));
      }
      return;
    } finally {
      if (sendPreparationRef.current === preparation) {
        sendPreparationRef.current = undefined;
        setPreparingSend(false);
        if (options?.restoreComposerFocus) {
          requestAnimationFrame(() => {
            document.removeEventListener(
              "pointerdown",
              recordPointerInteraction,
              true,
            );
            const activeElement = document.activeElement;
            if (
              !pointerInteractionDuringPreparation
              && activeComposerScopeKeyRef.current === preparationScopeKey
              && (
                !activeElement
                || activeElement === document.body
                || activeElement === preparationFocusedElement
              )
            ) {
              inputRef.current?.focus({ synchronous: true });
            }
          });
        }
      } else if (options?.restoreComposerFocus) {
        document.removeEventListener(
          "pointerdown",
          recordPointerInteraction,
          true,
        );
      }
    }
  };

  const sendThreadTurn = async (
    queued?: QueuedTurnDraft,
    options?: {
      backendQueueProjection?: {
        queued: QueuedTurnDraft;
        scopeKey: string;
        submittedSnapshot: ComposerDraftSnapshot;
      };
      payload?: ComposerTurnPayload;
      queueClaimed?: boolean;
    },
  ): Promise<boolean> => {
    const backendQueueSubmission = options?.backendQueueProjection;
    const submittedScopeKey =
      backendQueueSubmission?.scopeKey ?? composerScopeKey;
    const submittedSnapshot =
      backendQueueSubmission?.submittedSnapshot
      ?? latestDraftSnapshotRef.current.snapshot;
    const submittedScopeIsVisible = (): boolean =>
      activeComposerScopeKeyRef.current === submittedScopeKey;

    if (!props.thread || !props.desktopApi?.startTurn) {
      if (backendQueueSubmission) {
        removeQueuedTurnInScope(
          backendQueueSubmission.scopeKey,
          backendQueueSubmission.queued,
        );
        restoreSubmittedComposerDraftInScope(
          submittedScopeKey,
          submittedSnapshot,
        );
      }
      if (!backendQueueSubmission || submittedScopeIsVisible()) {
        updateSending(false);
      }
      restoreQueuedTurnIfClaimed(queued, options?.queueClaimed, submittedScopeKey);
      if (queued && options?.queueClaimed) {
        globalQueuedTurnReleaseScopeKeys.delete(submittedScopeKey);
      }
      return false;
    }

    const payloadOrPromise =
      options?.payload
      ?? (queued
        ? buildQueuedTurnPayload(queued)
        : buildTurnPayload(
            canonicalDraft,
            imageAttachments,
            fileAttachments,
            skillTokens,
          ));
    const payload = isPromiseLike(payloadOrPromise)
      ? await payloadOrPromise
      : payloadOrPromise;
    if (payload.input.length === 0 || props.disabled) {
      if (backendQueueSubmission) {
        removeQueuedTurnInScope(
          backendQueueSubmission.scopeKey,
          backendQueueSubmission.queued,
        );
        restoreSubmittedComposerDraftInScope(
          submittedScopeKey,
          submittedSnapshot,
        );
      }
      restoreQueuedTurnIfClaimed(queued, options?.queueClaimed, submittedScopeKey);
      if (queued && options?.queueClaimed) {
        globalQueuedTurnReleaseScopeKeys.delete(submittedScopeKey);
      }
      return false;
    }

    // A released queue entry carries the mode it was queued with; a fresh
    // send takes the toggle's.
    const collaborationMode = queued
      ? queued.collaborationMode
      : planModeForSend("turn", planModeEnabled && supportsPlanMode).collaborationMode;

    let optimisticMessageId: string | undefined;
    if (!backendQueueSubmission) {
      props.onBeforeSendTurn?.();
      props.onPendingStatusChange?.(
        collaborationMode ? "Planning" : "Thinking",
      );
      optimisticMessageId = props.addOptimisticUserMessage?.(
        payload.displayText,
        payload.imageParts,
      );
      setActiveOptimisticMessageId(optimisticMessageId);
    }
    if (!queued && !backendQueueSubmission) {
      resetComposerDraftAndState(composerScopeKey);
    }
    // Plan is used up once this send leaves, whether it starts a turn now or
    // waits in the owner's queue; a failed send turns it back on below.
    if (!queued && collaborationMode) {
      setPlanModeEnabled(false);
    }

    try {
      const response = await props.desktopApi.startTurn({
        backend: props.thread.source,
        federationTarget: props.thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: props.thread.id,
        ...(backendQueueSubmission?.queued.queueEntryId
          ? { queueEntryId: backendQueueSubmission.queued.queueEntryId }
          : {}),
        input: payload.input,
        executionMode: props.thread.executionMode,
        collaborationMode,
        model: selectedModelOption?.id,
        reasoningEffort: supportsReasoning ? selectedReasoningEffort : undefined,
        serviceTier: selectedServiceTier,
        fastMode: props.thread.source === "codex" && supportsFast
          ? Boolean(currentSettings?.fastMode)
          : undefined,
        ...(queued?.reviewFix ? { reviewFix: true } : {}),
      });
      // Only once the turn is actually accepted. Reporting the reply before
      // the await would clear the thread out of the Attention work queue even
      // when the send threw — a message that never left, on a lens whose whole
      // purpose is to not lose work silently.
      if (response.queueStatus !== "queued") reportAcceptedReply(props.thread, response.queueEntryId);
      if (response.queueStatus === "queued") {
        if (optimisticMessageId) {
          props.removeOptimisticMessage?.(optimisticMessageId);
          if (submittedScopeIsVisible()) {
            setActiveOptimisticMessageId(undefined);
          }
        }
        if (!backendQueueSubmission) {
          props.onPendingStatusChange?.(undefined, { preserveActiveTurn: true });
        }
        const queueEntryId = response.queueEntryId ?? response.turnId;
        if (backendQueueSubmission) {
          updateQueuedTurnInScope(
            backendQueueSubmission.scopeKey,
            backendQueueSubmission.queued,
            (current) => ({
              ...current,
              backendQueuePending: false,
              model: selectedModelOption?.id,
              input: payload.input,
              queueEntryId,
              ...(typeof response.queueEntryCreatedAt === "number"
                ? { queueEntryCreatedAt: response.queueEntryCreatedAt }
                : {}),
            }),
          );
        } else {
          enqueueQueuedTurnInScope(submittedScopeKey, {
            ...(queued ?? {
              id: createQueuedTurnId(),
              text: canonicalDraft,
              imageAttachments,
              fileAttachments,
            }),
            input: payload.input,
            model: selectedModelOption?.id,
            queueEntryId,
          });
        }
        if (submittedScopeIsVisible()) updateSending(false);
      } else {
        if (backendQueueSubmission) {
          removeQueuedTurnInScope(
            backendQueueSubmission.scopeKey,
            backendQueueSubmission.queued,
          );
          if (submittedScopeIsVisible()) {
            props.onBeforeSendTurn?.();
            if (!terminalTurnKeysRef.current.has(`${composerScopeKey}:${response.turnId}`)) {
              props.onPendingStatusChange?.(
                collaborationMode ? "Planning" : "Thinking",
              );
            }
            optimisticMessageId = props.addOptimisticUserMessage?.(
              payload.displayText,
              payload.imageParts,
              response.turnId,
            );
            setActiveOptimisticMessageId(optimisticMessageId);
          }
        }
        // This send opened the turn. Its id, not its text, identifies the
        // owner's copy: a federated send rewrites thread links on the way.
        if (optimisticMessageId) {
          props.bindOptimisticUserMessageToTurn?.(
            optimisticMessageId,
            response.turnId,
          );
        }
        if (submittedScopeIsVisible()) {
          if (updateActiveTurnId(response.turnId, { scopeKey: submittedScopeKey })) {
            props.onActiveTurnIdChange?.(response.turnId);
          }
        } else if (
          !backendQueueSubmission
          && !terminalTurnKeysRef.current.has(`${submittedScopeKey}:${response.turnId}`)
        ) {
          props.onActiveTurnIdChange?.(response.turnId);
        }
      }
      // Queued turns only carry their serialized text, but that text is
      // self-describing (`[@label](~/path)` markdown), so the scan alone
      // recovers chip references there. Scan the outgoing display text —
      // it also carries the appended file references, so a dropped file
      // inside a tracked repo links that repo.
      const sentReferencedDirectoryPaths = listDraftReferencedDirectories(
        payload.displayText,
        queued ? undefined : skillTokens,
      )
        .map((directory) => directory.path)
        .filter((path): path is string => Boolean(path));
      if (sentReferencedDirectoryPaths.length > 0) {
        props.onAttachDirectoryReferences?.(sentReferencedDirectoryPaths, {
          backend: props.thread.source,
          federationTarget:
            props.thread.federation?.ref.target ?? rendererFederationTarget,
          threadId: props.thread.id,
        });
      }
      if (queued) {
        if (!options?.queueClaimed) {
          removeQueuedTurnInScope(submittedScopeKey, queued);
        }
      } else {
        recordComposerDraftHistory(
          submittedScopeKey,
          submittedSnapshot,
          "sent",
          payload.displayText,
        );
      }
      return true;
    } catch (error) {
      if (backendQueueSubmission) {
        removeQueuedTurnInScope(
          backendQueueSubmission.scopeKey,
          backendQueueSubmission.queued,
        );
      }
      if (optimisticMessageId) {
        props.removeOptimisticMessage?.(optimisticMessageId);
      }
      if (!queued) {
        const recoveredSubmittedDraft =
          backendQueueSubmission || !submittedScopeIsVisible()
            ? restoreSubmittedComposerDraftInScope(
                submittedScopeKey,
                submittedSnapshot,
              )
            : recoverSubmittedComposerDraft(submittedSnapshot);
        if (
          collaborationMode
          && recoveredSubmittedDraft
          && submittedScopeIsVisible()
        ) {
          setPlanModeEnabled(true);
        }
      }
      if (!backendQueueSubmission || submittedScopeIsVisible()) {
        props.onActiveTurnIdChange?.(undefined, { onlyIfUnconfirmed: true, clearPendingStatus: true });
      }
      if (submittedScopeIsVisible()) {
        updateSending(false);
        setInterrupting(false);
        setSteering(false);
        if (!confirmedActiveTurnIdRef.current) {
          updateActiveTurnId(undefined, { scopeKey: submittedScopeKey });
        }
        setActiveOptimisticMessageId(undefined);
        setSendError(error instanceof Error ? error.message : String(error));
      }
      restoreQueuedTurnIfClaimed(queued, options?.queueClaimed, submittedScopeKey);
      if (queued && options?.queueClaimed) {
        globalQueuedTurnReleaseScopeKeys.delete(submittedScopeKey);
      }
      return false;
    }
  };

  const sendQueuedTurn = async (queued: QueuedTurnDraft): Promise<void> => {
    const claimedQueuedTurn = claimQueuedTurn(queued);
    if (!claimedQueuedTurn) {
      globalQueuedTurnReleaseScopeKeys.delete(composerScopeKey);
      return;
    }

    if (claimedQueuedTurn.reviewCommand) {
      await submitReviewCommand(claimedQueuedTurn.reviewCommand, {
        queueClaimed: true,
        queued: claimedQueuedTurn,
      });
      return;
    }

    await sendThreadTurn(claimedQueuedTurn, { queueClaimed: true });
  };

  // Operator-initiated "Send now" on a queued/scheduled entry. Bypasses the
  // release schedule and fires the turn immediately. Mirrors the auto-release
  // effect's coordination (global scope-key guard + sending flag) so the
  // background releaser in useQueuedTurnRelease can't double-send the claimed
  // turn.
  const sendQueuedTurnNow = (queued: QueuedTurnDraft): void => {
    if (queued.scheduledActionId) {
      if (!props.desktopApi?.sendScheduledThreadActionNow) {
        setSendError("Sending scheduled actions now is unavailable.");
        return;
      }
      updateSending(true);
      void props.desktopApi.sendScheduledThreadActionNow({
        federationTarget: props.thread?.federation?.ref.target
          ?? rendererFederationTarget,
        id: queued.scheduledActionId,
      }).then(
        (response) => {
          const failureMessage = scheduledActionFailureMessage(response.action);
          if (failureMessage) {
            updateSending(false);
            reportQueuedFailure(failureMessage);
            return;
          }
          if (
            response.action.status === "held"
            || response.action.status === "scheduled"
            || response.action.status === "dispatching"
            || response.action.status === "queued"
          ) {
            upsertScheduledProjectionInScope(composerScopeKey, {
              ...queued,
              backendQueuePending: response.action.status === "dispatching",
              queueEntryId:
                response.action.status === "held"
                || response.action.status === "queued"
                  ? response.action.queueEntryId
                  : undefined,
              scheduledSendAt:
                response.action.status === "scheduled"
                  ? response.action.scheduledFor
                  : undefined,
              manualReleaseRequired:
                response.action.status === "held"
                || response.action.manualReleaseRequired
                  ? true
                  : undefined,
              holdReason:
                response.action.status === "held"
                  ? response.action.errorMessage
                    ?? "The queued turn is still held for manual retry."
                  : undefined,
            });
          } else {
            removeQueuedTurn(queued);
            if (response.action.status === "started" && props.thread) {
              props.onUserRepliedToThread?.(props.thread);
            }
          }
          updateSending(false);
        },
        (error) => {
          updateSending(false);
          reportQueuedFailure(error instanceof Error ? error.message : String(error));
        },
      );
      return;
    }
    if (
      props.disabled ||
      sending ||
      activeTurnIdRef.current ||
      globalQueuedTurnReleaseScopeKeys.has(composerScopeKey)
    ) {
      return;
    }
    globalQueuedTurnReleaseScopeKeys.add(composerScopeKey);
    updateSending(true);
    void sendQueuedTurn(queued).finally(() => {
      updateSending(false);
    });
  };

  useEffect(() => {
    if (activeTurnId) {
      queuedAutoReleaseAttemptIdRef.current = undefined;
      return;
    }
    if (
      !nextReleasableQueuedTurn ||
      globalQueuedTurnReleaseScopeKeys.has(composerScopeKey) ||
      props.threadBusy ||
      activeTurnId ||
      activeTurnIdRef.current ||
      sending ||
      props.launchpad ||
      props.disabled
    ) {
      return;
    }
    if (queuedAutoReleaseAttemptIdRef.current === nextReleasableQueuedTurn.id) {
      return;
    }

    queuedAutoReleaseAttemptIdRef.current = nextReleasableQueuedTurn.id;
    globalQueuedTurnReleaseScopeKeys.add(composerScopeKey);
    updateSending(true);
    void sendQueuedTurn(nextReleasableQueuedTurn).finally(() => {
      updateSending(false);
    });
  }, [
    activeTurnId,
    nextReleasableQueuedTurn,
    scheduleTick,
    sending,
    props.threadBusy,
    props.disabled,
    props.launchpad,
  ]);

  useEffect(() => {
    if (
      !pendingSteer ||
      pendingSteer.status !== "pending" ||
      activeTurnId ||
      props.launchpad
      || pendingSteerAutoAdmissionAttemptIdRef.current === pendingSteer.id
    ) {
      return;
    }

    pendingSteerAutoAdmissionAttemptIdRef.current = pendingSteer.id;
    void submitPendingSteer(
      pendingSteer,
      pendingSteer.expectedTurnId,
      composerScopeKey,
    );
  }, [activeTurnId, pendingSteer, props.launchpad, queuedTurn]);

  const queueCurrentDraft = (
    options?: { scheduledSendAt?: number },
  ): Promise<void> | undefined => {
    if (
      queueCurrentDraftInFlightRef.current
      || (
        !hasComposerContent
        && imageAttachments.length === 0
        && fileAttachments.length === 0
      )
    ) {
      return;
    }

    queueCurrentDraftInFlightRef.current = true;
    const plan = planModeForSend(
      props.thread ? "scheduled" : "local-queue",
      planModeEnabled && supportsPlanMode,
    );
    const complete = async (payload: ComposerTurnPayload): Promise<void> => {
      try {
        if (payload.input.length === 0) {
          return;
        }

        if (props.thread) {
          if (!props.desktopApi?.createScheduledThreadAction) {
            setSendError("Backend-owned queuing is unavailable.");
            return;
          }
          const response = await props.desktopApi.createScheduledThreadAction({
            backend: props.thread.source,
            federationTarget: props.thread.federation?.ref.target
              ?? rendererFederationTarget,
            threadId: props.thread.id,
            kind: "turn",
            origin: "desktop",
            scheduledFor: options?.scheduledSendAt ?? Date.now(),
            displayText: payload.displayText,
            imageAttachments,
            fileAttachments,
            turn: {
              input: payload.input,
              executionMode: props.thread.executionMode,
              model: selectedModelOption?.id,
              ...(plan.collaborationMode
                ? { collaborationMode: plan.collaborationMode }
                : {}),
              reasoningEffort: supportsReasoning
                ? selectedReasoningEffort
                : undefined,
              serviceTier: selectedServiceTier,
              fastMode:
                props.thread.source === "codex" && supportsFast
                  ? Boolean(currentSettings?.fastMode)
                  : undefined,
            },
          });
          const failureMessage = scheduledActionFailureMessage(response.action);
          if (failureMessage) throw new Error(failureMessage);
          if (
            response.action.status === "scheduled"
            || response.action.status === "dispatching"
            || response.action.status === "queued"
          ) {
            upsertScheduledProjectionInScope(composerScopeKey, {
              id: `scheduled-projection:${response.action.id}`,
              scheduledActionId: response.action.id,
              model: response.action.turn?.model,
              input: payload.input,
              ...(plan.collaborationMode
                ? { collaborationMode: plan.collaborationMode }
                : {}),
              text: canonicalDraft,
              imageAttachments,
              fileAttachments,
              ...(response.action.status === "scheduled"
                ? { scheduledSendAt: response.action.scheduledFor }
                : {}),
              ...(response.action.status === "dispatching"
                ? { backendQueuePending: true }
                : {}),
              ...(response.action.status === "queued"
                && response.action.queueEntryId
                ? { queueEntryId: response.action.queueEntryId }
                : {}),
            });
          }
        } else {
          enqueueQueuedTurn({
            id: createQueuedTurnId(),
            input: payload.input,
            ...(plan.collaborationMode
              ? { collaborationMode: plan.collaborationMode }
              : {}),
            text: canonicalDraft,
            imageAttachments,
            fileAttachments,
          });
        }
        if (plan.clearPlan) {
          setPlanModeEnabled(false);
        }
        recordComposerDraftHistory(
          composerScopeKey,
          latestDraftSnapshotRef.current.snapshot,
          "abandoned",
        );
        clearComposerDraftSnapshot(composerScopeKey);
        clearComposerDraft();
        setImageAttachments([]);
        setFileAttachments([]);
        setScheduledDraftSendAt(undefined);
        setScheduleArmed(true);
        setReviewConfig(undefined);
        setSendError(undefined);
      } catch (error) {
        setSendError(error instanceof Error ? error.message : String(error));
      } finally {
        queueCurrentDraftInFlightRef.current = false;
      }
    };
    const payload = buildTurnPayload(
      canonicalDraft,
      imageAttachments,
      fileAttachments,
      skillTokens,
    );
    if (isPromiseLike(payload)) {
      return payload.then(complete, () => {
        queueCurrentDraftInFlightRef.current = false;
      });
    }
    return complete(payload);
  };

  const queueReviewCommand = (
    reviewCommand: {
      cwd?: string;
      displayText: string;
      runMode?: ReviewRunMode;
      afterReview?: ReviewAfterAction;
      continuation?: string;
      codeReviewLevel?: ClaudeCodeReviewLevel;
      target: AppServerReviewTarget;
      reviewer?: ReviewerSettings;
    },
    options?: { scheduledSendAt?: number; batchContinuation?: boolean },
  ): Promise<true | string> | undefined => {
    // Setup has no thread id yet. Keep the review in the starting composer's
    // FIFO; handoffLaunchpadComposer moves it to the thread before selection.
    if (props.launchpad && (props.launchpadMaterializing || sendingRef.current)) {
      const reviewer = reviewCommand.reviewer
        ?? ((reviewConfig?.reviewer || reviewerSelection.fallback)
          && reviewerSelection.backend
          ? {
              backend: reviewerSelection.backend,
              model: reviewerSelection.model?.id,
              reasoningEffort: reviewerSelection.reasoningEffort,
              cyberAccessProgram: reviewConfig?.reviewer?.cyberAccessProgram,
            }
          : undefined);
      enqueueQueuedTurnInScope(composerScopeKey, {
        id: createQueuedTurnId(),
        text: formatReviewCommand(reviewCommand.target),
        imageAttachments: [],
        fileAttachments: [],
        reviewCommand: { ...reviewCommand, ...(reviewer ? { reviewer } : {}) },
        ...(options?.scheduledSendAt ? { scheduledSendAt: options.scheduledSendAt } : {}),
      });
      if (latestDraftSnapshotRef.current.snapshot.draft.trim() !== "/review") {
        recordComposerDraftHistory(
          composerScopeKey,
          latestDraftSnapshotRef.current.snapshot,
          "abandoned",
        );
      }
      resetComposerDraftAndState(composerScopeKey);
      setScheduledDraftSendAt(undefined);
      setScheduleArmed(true);
      setReviewConfig(undefined);
      setSendError(undefined);
      return;
    }
    const claudeCodeReview = reviewCommand.runMode === "claude-code-review";
    const submittedScopeKey = composerScopeKey;
    const draftToSubmit = options?.batchContinuation ? undefined : latestDraftSnapshotRef.current.snapshot;
    const submittedThread = props.thread;
    const submittedReviewConfig = reviewConfig;
    const submittedSnapshot = draftToSubmit && (reviewConfig || parseReviewCommand(draftToSubmit.draft))
      ? draftToSubmit : undefined;
    const submittedSendAt = options?.scheduledSendAt ?? scheduledDraftSendAt;
    const submittedScheduleArmed = options?.scheduledSendAt !== undefined || scheduleArmed;
    if (submittedSnapshot) {
      resetComposerDraftAndState(submittedScopeKey);
      setScheduledDraftSendAt(undefined);
      setScheduleArmed(true);
      setReviewConfig(undefined);
      setSendError(undefined);
    }
    const enqueue = async (): Promise<void> => {
      // A queued Claude Code review reads as the command it will send.
      const text = claudeCodeReview
        ? claudeCodeReviewCommands({
            target: reviewCommand.target,
            separately: false,
            level: reviewCommand.codeReviewLevel ?? defaultCodeReviewLevel,
            repository: reviewCodeReviewRepository,
            fix: reviewCommand.afterReview === "auto-fix",
          }).commands[0] ?? formatReviewCommand(reviewCommand.target)
        : formatReviewCommand(reviewCommand.target);
      if (!submittedThread || !props.desktopApi?.createScheduledThreadAction) {
        throw new Error("Backend-owned review queuing is unavailable.");
      }
      const response = await props.desktopApi.createScheduledThreadAction({
        backend: submittedThread.source,
        federationTarget: submittedThread.federation?.ref.target
          ?? rendererFederationTarget,
        threadId: submittedThread.id,
        kind: "review",
        origin: "desktop",
        scheduledFor: options?.scheduledSendAt ?? Date.now(),
        displayText: reviewCommand.displayText,
        review: {
          target: reviewCommand.target,
          ...(submittedReviewConfig?.reviewTodo ? { todo: submittedReviewConfig.reviewTodo } : {}),
          draftText: text,
          delivery: "inline",
          ...(reviewCommand.runMode ? { runMode: reviewCommand.runMode } : {}),
          ...(reviewCommand.afterReview ? { afterReview: reviewCommand.afterReview } : {}),
          ...(reviewCommand.continuation ? { continuation: reviewCommand.continuation } : {}),
          cwd: reviewCommand.cwd,
          // Carry the picked reviewer through the queue so releasing it later
          // does not silently fall back to the thread's own provider. Claude
          // Code reviews its own thread at the chosen effort.
          ...(claudeCodeReview
            ? reviewCommand.codeReviewLevel ? { reasoningEffort: reviewCommand.codeReviewLevel } : {}
            : (submittedReviewConfig?.reviewer || reviewerSelection.fallback)
            && reviewerSelection.backend
            ? {
                reviewBackend: reviewerSelection.backend,
                model: reviewerSelection.model?.id,
                reasoningEffort: reviewerSelection.reasoningEffort,
                ...(submittedReviewConfig?.reviewer?.cyberAccessProgram
                  ? { cyberAccessProgram: submittedReviewConfig.reviewer.cyberAccessProgram }
                  : {}),
              }
            : {
                model: submittedThread.model,
                reasoningEffort: submittedThread.reasoningEffort,
              }),
          serviceTier: submittedThread.serviceTier,
          fastMode:
            submittedThread.source === "codex"
              ? submittedThread.fastMode
              : undefined,
        },
      });
      const failureMessage = scheduledActionFailureMessage(response.action);
      if (failureMessage) throw new Error(failureMessage);
      if (
        response.action.status === "scheduled"
        || response.action.status === "dispatching"
        || response.action.status === "queued"
      ) {
        upsertScheduledProjectionInScope(submittedScopeKey, {
          id: `scheduled-projection:${response.action.id}`,
          scheduledActionId: response.action.id,
          model: response.action.review?.model,
          ...(submittedReviewConfig?.reviewTodo
            ? { reviewTodoId: submittedReviewConfig.reviewTodo.id }
            : {}),
          text,
          imageAttachments: [],
          fileAttachments: [],
          ...(response.action.status === "scheduled"
            ? { scheduledSendAt: response.action.scheduledFor }
            : {}),
          ...(response.action.status === "dispatching"
            ? { backendQueuePending: true }
            : {}),
          ...(response.action.status === "queued" && response.action.queueEntryId
            ? { queueEntryId: response.action.queueEntryId }
            : {}),
          reviewCommand: {
            ...reviewCommand,
            ...(response.action.review?.reviewBackend ? { reviewer: {
              backend: response.action.review.reviewBackend,
              model: response.action.review.model,
              reasoningEffort: response.action.review.reasoningEffort,
              cyberAccessProgram: response.action.review.cyberAccessProgram,
            } } : {}),
          },
        });
      }
    };
    const queued = enqueue().then(
      () => {
        if (submittedSnapshot && submittedSnapshot.draft.trim() !== "/review") {
          recordComposerDraftHistory(
            submittedScopeKey,
            submittedSnapshot,
            "abandoned",
          );
        }
        return true as const;
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (
          submittedSnapshot
          && restoreRejectedReviewDraft(submittedScopeKey, submittedSnapshot)
        ) {
          setReviewConfig(submittedReviewConfig);
          setScheduledDraftSendAt(submittedSendAt);
          setScheduleArmed(submittedScheduleArmed);
        }
        if (isLiveComposerScope(submittedScopeKey)) {
          setSendError(message);
        }
        return message;
      },
    );
    return queued;
  };

  const shouldQueueThreadSubmit = (): boolean =>
    !props.launchpad &&
    (Boolean(props.threadBusy) ||
      Boolean(activeTurnIdRef.current) ||
      queuedTurns.some((queued) =>
        Boolean(queued.backendQueuePending || queued.queueEntryId)
      ) ||
      sendingRef.current);

  const scheduleLaunchpadMaterialization = async (
    scheduledSendAt: number,
    reviewTarget?: AppServerReviewTarget,
  ): Promise<void> => {
    if (
      !props.launchpad
      || !props.onMaterializeLaunchpad
      || props.disabled
      || sendingRef.current
      || turnPayloadPreparationInFlightRef.current
    ) {
      return;
    }

    // A review is not a message, so Plan waits for the next one.
    const collaborationMode = reviewTarget
      ? undefined
      : planModeForSend("scheduled", planModeEnabled && supportsPlanMode).collaborationMode;
    const submittedScopeKey = composerScopeKey;
    const submittedSnapshot = beginLaunchpadSubmission(submittedScopeKey);
    setSendError(undefined);
    updateSending(true);
    props.onPendingStatusChange?.(
      props.launchpad.codexEnvironmentId && selectedCodexEnvironment?.setupScript
        ? "Running environment setup"
        : "Scheduling thread",
    );
    try {
      let input: AppServerTurnInputItem[] | undefined;
      if (!reviewTarget) {
        const payloadOrPromise = buildTurnPayload(
          canonicalDraft,
          imageAttachments,
          fileAttachments,
          skillTokens,
        );
        const payload = isPromiseLike(payloadOrPromise)
          ? await payloadOrPromise
          : payloadOrPromise;
        if (payload.input.length === 0) {
          restoreSubmittedComposerDraftInScope(submittedScopeKey, submittedSnapshot);
          return;
        }
        input = payload.input;
      }
      await props.onMaterializeLaunchpad(
        props.launchpad.directoryKey,
        input,
        collaborationMode,
        reviewTarget,
        listDraftReferencedDirectories(
          appendFileReferenceMarkdown(canonicalDraft, fileAttachments),
          skillTokens,
        )
          .map((directory) => directory.path)
          .filter((path): path is string => Boolean(path)),
        scheduledSendAt,
      );
      setReviewConfig(undefined);
      setScheduledDraftSendAt(undefined);
      setScheduleArmed(true);
      if (collaborationMode) {
        setPlanModeEnabled(false);
      }
    } catch (error) {
      restoreFailedLaunchpadDraft(error, submittedScopeKey, submittedSnapshot);
      if (!(error instanceof LaunchpadFirstTurnError)) {
        setSendError(error instanceof Error ? error.message : String(error));
      }
    } finally {
      props.onPendingStatusChange?.(undefined);
      updateSending(false);
    }
  };

  const scheduleCurrentDraft = (scheduledSendAt: number): void => {
    if (props.disabled) {
      return;
    }

    const reviewCommand = parsedReviewCommand;
    if (props.launchpad) {
      if (reviewCommand) {
        if (isBareReviewCommand) {
          setScheduledDraftSendAt(scheduledSendAt);
          setScheduleArmed(true);
          setReviewConfig(
            reviewConfig ??
              createReviewConfig({
                directory: props.directory,
                thread: props.thread,
              })
          );
          setSendError(undefined);
          return;
        }
        if (imageAttachments.length > 0) {
          setSendError("/review does not accept image attachments.");
          return;
        }
        if (reviewWorkspaceSelectionRequired) {
          setScheduledDraftSendAt(scheduledSendAt);
          setScheduleArmed(true);
          setReviewConfig(
            createReviewConfig({
              directory: props.directory,
              reviewCommand,
              thread: props.thread,
            })
          );
          setSendError("Choose a project to review.");
          return;
        }
        void scheduleLaunchpadMaterialization(
          scheduledSendAt,
          reviewCommand.target,
        );
        return;
      }
      void scheduleLaunchpadMaterialization(scheduledSendAt);
      return;
    }

    // Scheduling a bare /code-review opens the panel with the time armed,
    // as scheduling a bare /review does.
    if (draftOpensCodeReviewPanel) {
      enterReviewComposer();
      setScheduledDraftSendAt(scheduledSendAt);
      setScheduleArmed(true);
      return;
    }
    if (reviewCommand) {
      if (isBareReviewCommand) {
        setScheduledDraftSendAt(scheduledSendAt);
        setScheduleArmed(true);
        setReviewConfig(
          reviewConfig ??
            createReviewConfig({
              directory: props.directory,
              thread: props.thread,
            })
        );
        setSendError(undefined);
        return;
      }
      if (imageAttachments.length > 0) {
        setSendError("/review does not accept image attachments.");
        return;
      }
      if (reviewWorkspaceSelectionRequired) {
        setScheduledDraftSendAt(scheduledSendAt);
        setScheduleArmed(true);
        setReviewConfig(
          createReviewConfig({
            directory: props.directory,
            reviewCommand,
            thread: props.thread,
          })
        );
        setSendError("Choose a project to review.");
        return;
      }
      queueReviewCommand(withDefaultReviewAfterAction(reviewCommand), { scheduledSendAt });
      return;
    }

    void queueCurrentDraft({ scheduledSendAt });
  };

  const submitPendingSteer = async (
    pending: PendingSteerDraft,
    expectedTurnId = activeTurnIdRef.current,
    expectedScopeKey = composerScopeKey,
  ): Promise<void> => {
    const turnId = expectedTurnId;
    if (!props.thread || !turnId || !props.desktopApi?.steerTurn) {
      setSendError("Steering is not available for this backend.");
      return;
    }
    const payloadOrPromise = pending.input
      ? { input: pending.input }
      : buildQueuedTurnPayload(pending);
    const payload = isPromiseLike(payloadOrPromise)
      ? await payloadOrPromise
      : payloadOrPromise;
    if (
      activeComposerScopeKeyRef.current !== expectedScopeKey
    ) {
      return;
    }
    if (
      payload.input.length === 0 ||
      props.disabled ||
      steeringRequestIdRef.current !== undefined
    ) {
      return;
    }

    const expectedScopeIsVisible = (): boolean =>
      activeComposerScopeKeyRef.current === expectedScopeKey;
    steeringRequestIdRef.current = pending.id;
    setSendError(undefined);
    setSteering(true);
    updatePendingSteer((current) =>
      current?.text === pending.text &&
      current.imageAttachments === pending.imageAttachments
        ? { ...current, status: "steering" }
        : current
    );
    props.onPendingStatusChange?.(
      pending.delivery === "now" ? "Interrupting" : "Steering",
    );
    // The owner can start a fallback before its admission response arrives.
    // Keep observations only for this in-flight request, so a stale receipt
    // cannot restore a queue chip already removed by the owner's projection.
    const observedFallbackActions = new Map<string, ScheduledThreadAction>();
    const stopObserving = props.desktopApi.onAgentEvent?.((event) => {
      if (event.notification.method !== "thread/scheduledAction/updated") return;
      const action = event.notification.params.action;
      if (!isScheduledThreadAction(action)) return;
      if (!agentEventMatchesThread(event, props.thread!, action.threadId)) return;
      const previous = observedFallbackActions.get(action.id);
      if (previous?.status === "started" || (previous && previous.updatedAt > action.updatedAt)) return;
      observedFallbackActions.set(action.id, action);
    });
    try {
      const responsePromise = props.desktopApi.steerTurn({
        backend: props.thread.source,
        federationTarget: props.thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: props.thread.id,
        expectedTurnId: turnId,
        input: payload.input,
        requestId: pending.id,
        ...(pending.delivery === "now" ? { delivery: "now" as const } : {}),
        fallback: {
          displayText: pending.text,
          imageAttachments: pending.imageAttachments,
          fileAttachments: pending.fileAttachments,
          turn: {
            input: payload.input,
            executionMode: props.thread.executionMode,
            model: selectedModelOption?.id,
            ...(pending.collaborationMode
              ? { collaborationMode: pending.collaborationMode }
              : {}),
            reasoningEffort: supportsReasoning
              ? selectedReasoningEffort
              : undefined,
            serviceTier: selectedServiceTier,
            fastMode:
              props.thread.source === "codex" && supportsFast
                ? Boolean(currentSettings?.fastMode)
                : undefined,
          },
        },
      });
      if (
        pending.clearComposerDraftOnAdmission
        && activeComposerScopeKeyRef.current === expectedScopeKey
      ) {
        recordComposerDraftHistory(
          expectedScopeKey,
          latestDraftSnapshotRef.current.snapshot,
          "abandoned",
        );
        clearComposerDraftSnapshot(expectedScopeKey);
        clearComposerDraft();
        setImageAttachments([]);
        setFileAttachments([]);
        setReviewConfig(undefined);
      }
      const response = await responsePromise;
      // Steering is a reply too, and like the send path this only counts once
      // the backend has taken it — a throw below must leave the thread in the
      // Attention queue.
      if (response.disposition === "steered" || response.disposition === "started"
        || (response.disposition === "queued" && !response.queueEntryId)) {
        props.onUserRepliedToThread?.(props.thread);
      }
      if (response.disposition === "queued") {
        if (steeringRequestIdRef.current === pending.id) {
          steeringRequestIdRef.current = undefined;
          props.onPendingStatusChange?.(response.queueEntryId
            ? expectedScopeIsVisible() && activeTurnIdRef.current ? "Thinking" : undefined
            : "Queued");
        }
        // An owner queue receipt is projected by queue events, including a
        // cancellation that may already have arrived. Provider buffering
        // keeps the pending steer until a transcript item acknowledges it.
        if (expectedScopeIsVisible()) {
          updatePendingSteer((current) => {
            if (current?.id !== pending.id) return current;
            return response.queueEntryId ? undefined : { ...current, status: "queued" };
          });
          setSendError(undefined);
        } else if (response.queueEntryId) {
          savePendingSteerSnapshot(expectedScopeKey);
        }
      }
      if (
        (response.disposition === "scheduled" || response.disposition === "started")
        && response.scheduledAction
      ) {
        const receipt = response.scheduledAction;
        const observed = observedFallbackActions.get(receipt.id);
        const action = receipt.status === "started"
          ? receipt
          : observed && (observed.status === "started" || observed.updatedAt >= receipt.updatedAt)
            ? observed
            : receipt;
        const failureMessage = scheduledActionFailureMessage(action);
        if (failureMessage) throw new Error(failureMessage);
        if (action.status === "started") {
          const projected = draftStore.getQueuedTurns(expectedScopeKey).find((queued) =>
            queued.scheduledActionId === action.id
            || (action.queueEntryId && queued.queueEntryId === action.queueEntryId));
          if (projected) removeQueuedTurnInScope(expectedScopeKey, projected);
        } else {
          upsertScheduledProjectionInScope(expectedScopeKey, {
            id: `scheduled-projection:${action.id}`,
            scheduledActionId: action.id,
            model: action.turn?.model,
            input: payload.input,
            text: pending.text,
            imageAttachments: pending.imageAttachments,
            fileAttachments: pending.fileAttachments,
            ...(action.status === "scheduled"
              ? { scheduledSendAt: action.scheduledFor }
              : {}),
            ...(action.status === "dispatching"
              ? { backendQueuePending: true }
              : {}),
            ...(action.status === "queued" && action.queueEntryId
              ? { queueEntryId: action.queueEntryId }
              : {}),
          });
        }
        if (steeringRequestIdRef.current === pending.id) steeringRequestIdRef.current = undefined;
        if (expectedScopeIsVisible()) {
          setPendingSteer(undefined);
          setSendError(undefined);
        } else {
          savePendingSteerSnapshot(expectedScopeKey);
        }
        if (action.status !== "started" && response.fallbackReason === "native-review") {
          showComposerNotice({
            title: "Message queued",
            message: "Steering is unavailable during this type of Codex review. Your message was queued instead.",
            tone: "neutral",
          });
        }
      }
      if (response.disposition === "held") {
        const projection = {
          id: response.scheduledAction
            ? `scheduled-projection:${response.scheduledAction.id}`
            : `backend-queued:${response.queueEntryId ?? pending.id}`,
          scheduledActionId: response.scheduledAction?.id,
          model: response.scheduledAction?.turn?.model,
          queueEntryId: response.queueEntryId,
          manualReleaseRequired: true,
          holdReason:
            response.holdReason
            ?? "The turn ended before this steering message could be delivered.",
          input: payload.input,
          text: pending.text,
          imageAttachments: pending.imageAttachments,
          fileAttachments: pending.fileAttachments,
        };
        if (response.scheduledAction) {
          upsertScheduledProjectionInScope(
            expectedScopeKey,
            projection,
            { atHead: true },
          );
        } else {
          upsertBackendQueueProjectionInScope(expectedScopeKey, projection);
        }
        if (steeringRequestIdRef.current === pending.id) {
          steeringRequestIdRef.current = undefined;
        }
        if (expectedScopeIsVisible()) {
          setPendingSteer(undefined);
          setSendError(undefined);
          if (activeTurnIdRef.current) {
            props.onPendingStatusChange?.("Thinking");
          } else {
            props.onPendingStatusChange?.(undefined, { preserveActiveTurn: true });
          }
        } else {
          savePendingSteerSnapshot(expectedScopeKey);
          props.onPendingStatusChange?.(undefined, { preserveActiveTurn: true });
        }
      }
    } catch (error) {
      if (steeringRequestIdRef.current === pending.id) {
        steeringRequestIdRef.current = undefined;
      }
      // Rescue ONLY failures that prove the steer never left this
      // machine (the synchronous "peer is not connected" pre-send
      // throw). A timeout is ambiguous — the steer may have been
      // delivered and applied, and scheduling a rescue then would send
      // the message twice; those stay renderer-parked with retry.
      const provenUndelivered =
        error instanceof Error && error.message.includes("is not connected");
      const rescued = await (async () => {
        if (
          !provenUndelivered
          || !props.thread
          || !props.desktopApi?.createScheduledThreadAction
        ) {
          return false;
        }
        try {
          const rescueResponse =
            await props.desktopApi.createScheduledThreadAction({
              backend: props.thread.source,
              federationTarget: props.thread.federation?.ref.target ??
                readRendererFederationTarget(),
              threadId: props.thread.id,
              kind: "turn",
              origin: "desktop",
              scheduledFor: Date.now(),
              displayText: pending.text,
              imageAttachments: pending.imageAttachments,
              fileAttachments: pending.fileAttachments,
              turn: {
                input: payload.input,
                executionMode: props.thread.executionMode,
                model: selectedModelOption?.id,
                reasoningEffort: supportsReasoning
                  ? selectedReasoningEffort
                  : undefined,
                serviceTier: selectedServiceTier,
                fastMode:
                  props.thread.source === "codex" && supportsFast
                    ? Boolean(currentSettings?.fastMode)
                    : undefined,
              },
            });
          const action = rescueResponse.action;
          if (scheduledActionFailureMessage(action)) {
            return false;
          }
          upsertScheduledProjectionInScope(expectedScopeKey, {
            id: `scheduled-projection:${action.id}`,
            scheduledActionId: action.id,
            model: action.turn?.model,
            input: payload.input,
            text: pending.text,
            imageAttachments: pending.imageAttachments,
            fileAttachments: pending.fileAttachments,
            ...(action.status === "dispatching"
              ? { backendQueuePending: true }
              : {}),
            ...(action.status === "queued" && action.queueEntryId
              ? { queueEntryId: action.queueEntryId }
              : {}),
          });
          setPendingSteer(undefined);
          return true;
        } catch {
          // Owner unreachable for the rescue too — fall through to the
          // renderer-parked pending state and its retry loop.
          return false;
        }
      })();
      if (!rescued) {
        if (expectedScopeIsVisible()) {
          updatePendingSteer((current) =>
            current?.text === pending.text &&
            current.imageAttachments === pending.imageAttachments
              ? { ...current, status: "pending" }
              : current
          );
          setSendError(error instanceof Error ? error.message : String(error));
        } else {
          savePendingSteerSnapshot(expectedScopeKey, pending);
        }
      } else if (expectedScopeIsVisible()) {
        setSendError(undefined);
      }
      props.onPendingStatusChange?.("Thinking");
    } finally {
      stopObserving?.();
      if (expectedScopeIsVisible()) {
        setSteering(false);
      }
    }
  };

  const createPendingSteer = (
    pending: QueuedTurnDraft,
    expectedTurnId = activeTurnIdRef.current,
    expectedScopeKey = composerScopeKey,
    clearComposerDraftOnAdmission = false,
    delivery?: SteerTurnDelivery,
  ):
    | PendingSteerDraft
    | Promise<PendingSteerDraft | undefined>
    | undefined => {
    const turnId = expectedTurnId;
    // One steer at a time. Refuse before reading any files: Enter waits for
    // that read, and this one could not go in.
    if (pendingSteerCreationInFlightRef.current || pendingSteer) {
      return undefined;
    }
    if (
      !props.thread
      || !turnId
      || activeTurnIdRef.current !== turnId
      || activeComposerScopeKeyRef.current !== expectedScopeKey
      || !props.desktopApi?.steerTurn
      || !supportsSteering
    ) {
      setSendError("Steering is not available for this model.");
      return undefined;
    }
    if (delivery === "now" && !supportsInterruptSteer) {
      setSendError("Interrupting is not available for this backend.");
      return undefined;
    }

    pendingSteerCreationInFlightRef.current = expectedScopeKey;
    const inputOrPayload = buildQueuedTurnPayload(pending);
    const complete = (
      input: AppServerTurnInputItem[],
    ): PendingSteerDraft | undefined => {
      try {
        if (
          input.length === 0
          || props.disabled
          || pendingSteer
          || activeTurnIdRef.current !== turnId
          || activeComposerScopeKeyRef.current !== expectedScopeKey
        ) {
          return undefined;
        }

        const accepted: PendingSteerDraft = {
          ...pending,
          clearComposerDraftOnAdmission,
          ...(delivery === "now" ? { delivery } : {}),
          expectedTurnId: turnId,
          input,
          status: "pending",
        };
        setSendError(undefined);
        setPendingSteer(accepted);
        return accepted;
      } finally {
        pendingSteerCreationInFlightRef.current = undefined;
      }
    };
    if (isPromiseLike(inputOrPayload)) {
      return inputOrPayload.then(
        (payload) => complete(payload.input),
        () => {
          pendingSteerCreationInFlightRef.current = undefined;
          return undefined;
        },
      );
    }
    return complete(inputOrPayload.input);
  };

  const steerCurrentDraft = (
    delivery?: SteerTurnDelivery,
  ): Promise<void> | undefined => {
    if (!props.thread || !activeTurnIdRef.current || !props.desktopApi?.steerTurn) {
      void queueCurrentDraft();
      setSendError("Steering is not available for this backend.");
      return;
    }
    if (!supportsSteering) {
      void queueCurrentDraft();
      setSendError("Steering is not available for this model.");
      return;
    }

    const plan = planModeForSend("steer", planModeEnabled && supportsPlanMode);
    const pending = {
      id: createQueuedTurnId(),
      text: canonicalDraft,
      // For the new turn the owner starts if the running one has ended.
      ...(plan.collaborationMode ? { collaborationMode: plan.collaborationMode } : {}),
      imageAttachments,
      fileAttachments,
    };
    const expectedTurnId = activeTurnIdRef.current;
    const expectedScopeKey = composerScopeKey;
    const created = createPendingSteer(
      pending,
      expectedTurnId,
      expectedScopeKey,
      true,
      delivery,
    );
    const continueSteering = (accepted?: PendingSteerDraft): void => {
      if (accepted) {
        if (plan.clearPlan) {
          setPlanModeEnabled(false);
        }
        if (plan.notApplied) {
          showComposerNotice({ title: "Plan mode", message: PLAN_NOT_APPLIED_TO_STEER });
        }
        void submitPendingSteer(
          accepted,
          expectedTurnId,
          expectedScopeKey,
        );
      } else if (
        activeTurnIdRef.current !== expectedTurnId
        && activeComposerScopeKeyRef.current === expectedScopeKey
      ) {
        // The turn ended while this read its files. The draft is still here,
        // so it goes as an ordinary send: it starts a turn, or queues behind
        // the next one.
        void submitTurnRef.current("default");
      }
    };
    if (isPromiseLike(created)) {
      return created.then(continueSteering);
    }
    continueSteering(created);
  };

  const rescueCancelledQueuedTurn = async (
    scopeKey: string,
    queued: QueuedTurnDraft,
  ): Promise<void> => {
    // The owner-side FIFO entry was already cancelled on the way into a
    // steer; parking the message in this renderer would strand it if the
    // window closes (and hide it from every other window). Re-create it
    // in the owner's durable scheduled-action store, and only fall back
    // to the local park when the owner is unreachable.
    const thread = props.thread;
    if (
      thread
      && props.desktopApi?.createScheduledThreadAction
      && queued.input
      && !queued.reviewCommand
    ) {
      try {
        const response = await props.desktopApi.createScheduledThreadAction({
          backend: thread.source,
          federationTarget: thread.federation?.ref.target ??
            readRendererFederationTarget(),
          threadId: thread.id,
          kind: "turn",
          origin: "desktop",
          scheduledFor: Date.now(),
          displayText: queued.text,
          imageAttachments: queued.imageAttachments,
          fileAttachments: queued.fileAttachments,
          turn: {
            input: queued.input,
            executionMode: thread.executionMode,
            ...(queued.collaborationMode
              ? { collaborationMode: queued.collaborationMode }
              : {}),
          },
        });
        const action = response.action;
        if (!scheduledActionFailureMessage(action)) {
          removeQueuedTurnInScope(scopeKey, queued);
          upsertScheduledProjectionInScope(scopeKey, {
            id: `scheduled-projection:${action.id}`,
            scheduledActionId: action.id,
            model: action.turn?.model,
            input: queued.input,
            ...(queued.collaborationMode
              ? { collaborationMode: queued.collaborationMode }
              : {}),
            text: queued.text,
            imageAttachments: queued.imageAttachments,
            fileAttachments: queued.fileAttachments,
            ...(action.status === "dispatching"
              ? { backendQueuePending: true }
              : {}),
            ...(action.status === "queued" && action.queueEntryId
              ? { queueEntryId: action.queueEntryId }
              : {}),
          });
          return;
        }
      } catch {
        // Owner unreachable — fall through to the local park below.
      }
    }
    preserveCancelledQueuedTurnInScope(scopeKey, queued);
  };

  /** The running turn still has the placeholder id, so no steer can name it. */
  const activeTurnIsUnnamed = (): boolean => Boolean(
    props.thread && activeTurnIdRef.current
    && isPendingTurnId(props.thread.id, activeTurnIdRef.current),
  );

  const steerQueuedTurn = async (queued: QueuedTurnDraft): Promise<void> => {
    const expectedTurnId = activeTurnIdRef.current;
    const expectedScopeKey = composerScopeKey;
    if (!expectedTurnId) {
      return;
    }
    if (activeTurnIsUnnamed()) {
      // Leave it queued. Steering cancels its queue entry first.
      setSendError(`${TURN_NOT_IDENTIFIED}. Try again in a moment.`);
      return;
    }
    let contentHash: string | undefined;
    if (queued.queueEntryId && !queued.input) {
      try {
        const content = await readQueuedMessage(queued, true);
        queued = restoreQueuedMessage(queued, content);
        contentHash = content.contentHash;
      } catch (error) {
        if (activeComposerScopeKeyRef.current === expectedScopeKey) {
          setSendError(error instanceof Error ? error.message : String(error));
        }
        return;
      }
    }
    const cancellation = await cancelServerManagedQueuedTurn(
      queued,
      expectedScopeKey,
      contentHash,
    );
    if (cancellation !== "cancelled") {
      return;
    }
    if (
      activeTurnIdRef.current !== expectedTurnId
      || activeComposerScopeKeyRef.current !== expectedScopeKey
    ) {
      void rescueCancelledQueuedTurn(expectedScopeKey, queued);
      return;
    }
    const continueSteering = (accepted?: PendingSteerDraft): void => {
      if (!accepted) {
        void rescueCancelledQueuedTurn(expectedScopeKey, queued);
        return;
      }
      removeQueuedTurnInScope(expectedScopeKey, queued);
      void submitPendingSteer(
        accepted,
        expectedTurnId,
        expectedScopeKey,
      );
    };
    const created = createPendingSteer(
      queued,
      expectedTurnId,
      expectedScopeKey,
    );
    if (isPromiseLike(created)) {
      await created.then(continueSteering);
    } else {
      continueSteering(created);
    }
  };

  /**
   * Sends text that did not come from the draft. It is passed to each path
   * as its own queued draft, so a failure never restores it into the
   * operator's reply and a success never clears what they were typing.
   */
  const submitReplyText = async (
    text: string,
    busyBehavior?: "queue",
    reviewFix?: boolean,
    collaborationMode?: AppServerCollaborationModeRequest,
  ): Promise<boolean> => {
    if (
      !props.thread
      || props.launchpad
      || props.disabled
      || !props.desktopApi?.startTurn
      || turnPayloadPreparationInFlightRef.current
      || sendPreparationRef.current
    ) {
      return false;
    }
    const input: AppServerTurnInputItem[] = [{ type: "text", text }];
    const payload: ComposerTurnPayload = { displayText: text, imageParts: [], input };
    const reply: QueuedTurnDraft = {
      id: createQueuedTurnId(),
      text,
      ...(reviewFix ? { reviewFix: true } : {}),
      // The reply carries its own mode; the composer's Plan toggle stays as
      // the operator left it.
      ...(collaborationMode && supportsPlanMode ? { collaborationMode } : {}),
      imageAttachments: [],
      fileAttachments: [],
      input,
    };

    if (shouldQueueThreadSubmit()) {
      const turnId = activeTurnIdRef.current;
      if (busyBehavior !== "queue" && turnId && !activeTurnIsUnnamed() && supportsSteering && !pendingSteer) {
        const created = createPendingSteer(reply, turnId, composerScopeKey);
        const pending = isPromiseLike(created) ? await created : created;
        if (pending) {
          // A steer that fails stays parked in the composer and retries.
          void submitPendingSteer(pending, turnId, composerScopeKey);
          return true;
        }
      }
      const queueEntryId = createQueuedTurnId();
      const backendQueueProjection: QueuedTurnDraft = {
        ...reply,
        id: queueEntryId,
        backendQueuePending: true,
        queueEntryId,
      };
      setSendError(undefined);
      updateSending(true);
      enqueueQueuedTurnInScope(composerScopeKey, backendQueueProjection);
      return await sendThreadTurn(reply, {
        backendQueueProjection: {
          queued: backendQueueProjection,
          scopeKey: composerScopeKey,
          submittedSnapshot: latestDraftSnapshotRef.current.snapshot,
        },
        payload,
      });
    }

    const submittedScopeKey = composerScopeKey;
    const prepared = await prepareThreadTurnPayload(payload);
    if (!prepared || activeComposerScopeKeyRef.current !== submittedScopeKey) {
      return false;
    }
    setSendError(undefined);
    updateSending(true);
    return await sendThreadTurn(reply, { payload: prepared });
  };

  const submitTurn = async (
    mode: "default" | "steer" | "interrupt" = "default",
    options?: { restoreComposerFocus?: boolean; tokenMiserDecisionMade?: boolean },
  ): Promise<void> => {
    if (cyberBlocksSubmit) return;
    if (!options?.tokenMiserDecisionMade && tokenMiserSendHeld()) return;
    // A slash command is not a message: it runs as typed and leaves dictation
    // alone, so a transcript is never appended to the command.
    const submitsCommand = (inputRef.current?.value ?? draft).trimStart().startsWith("/");
    if (goalCommand) {
      if (filesystemFederationTarget?.scope === "remote") {
        goalNotice("Goals are set on the machine that owns this thread.");
      } else if (!localGoalThreadId) {
        goalNotice("Start the thread first.");
      } else if (imageAttachments.length || fileAttachments.length || remoteFileUploads.uploads.length) {
        goalNotice("/goal does not accept attachments.");
      } else {
        const snapshot = latestDraftSnapshotRef.current.snapshot;
        await goalControls.run(goalCommand, goalNotice, () => {
          if (activeComposerScopeKeyRef.current === composerScopeKey
            && latestDraftSnapshotRef.current.snapshot.draft === snapshot.draft
            && latestDraftSnapshotRef.current.snapshot.imageAttachments.length === 0
            && !latestDraftSnapshotRef.current.snapshot.fileAttachments?.length) {
            resetComposerDraftAndState(composerScopeKey);
          }
        });
      }
      return;
    }
    if (dictation.phase !== "idle" && !submitsCommand) {
      // Send finishes dictation first. Nothing has been heard while
      // connecting, so that session is dropped and the draft goes as it is.
      const connecting = dictation.phase === "connecting";
      sendAfterDictationRef.current = { scopeKey: composerScopeKey, mode, options, ready: connecting };
      if (dictation.phase === "listening") void dictation.toggle();
      else if (connecting) dictation.cancel();
      return;
    }
    // The status line under the tray says why: the message would reference
    // files the owner does not have yet.
    if (
      remoteFileUploads.uploads.length > 0
      || Array.from(pendingImageBatchesRef.current.keys()).some(
        (destination) => destination.scopeKey === composerScopeKey,
      )
    ) {
      return;
    }
    if (forkCommand) {
      await submitForkCommand(forkCommand);
      return;
    }
    if (draftOpensCodeReviewPanel) {
      enterReviewComposer();
      return;
    }
    const reviewCommand = parsedReviewCommand;
    // A steer reads its attachments before it takes the draft, so the draft is
    // still here. Another Enter must not send the same message a second time.
    if (
      turnPayloadPreparationInFlightRef.current
      || sendPreparationRef.current
      || pendingSteerCreationInFlightRef.current === composerScopeKey
    ) {
      return;
    }
    if (
      reviewCommand &&
      sendingRef.current &&
      inFlightReviewSubmissionRef.current?.scopeKey === composerScopeKey &&
      inFlightReviewSubmissionRef.current.key === reviewSubmissionKey(reviewCommand)
    ) {
      return;
    }
    if (props.launchpad && (props.launchpadMaterializing || sendingRef.current)) {
      if (props.disabled || !hasLiveComposerContent()) return;
      if (reviewCommand) {
        if (isBareReviewCommand) {
          setReviewConfig(reviewConfig ?? createReviewConfig({
            directory: props.directory,
            thread: props.thread,
          }));
          setSendError(undefined);
        } else {
          await submitReviewCommand(withDefaultReviewAfterAction(reviewCommand));
        }
        return;
      }
      const scopeKey = composerScopeKey;
      const destination = getLaunchpadComposerDestination(draftStore, scopeKey);
      const snapshot = latestDraftSnapshotRef.current.snapshot;
      const text = canonicalDraft;
      const plan = planModeForSend("local-queue", planModeEnabled && supportsPlanMode);
      const queued: QueuedTurnDraft = {
        id: createQueuedTurnId(),
        text,
        backendQueuePending: true,
        ...(plan.collaborationMode ? { collaborationMode: plan.collaborationMode } : {}),
        imageAttachments: snapshot.imageAttachments,
        fileAttachments: snapshot.fileAttachments ?? [],
      };
      // Reserve FIFO order before attachment preparation can yield or the
      // launchpad can become a thread. The destination follows that handoff.
      enqueueQueuedTurnInScope(scopeKey, queued);
      resetComposerDraftAndState(scopeKey);
      if (plan.clearPlan) {
        setPlanModeEnabled(false);
      }
      try {
        const payload = await buildTurnPayload(text, imageAttachments, fileAttachments, skillTokens);
        updateQueuedTurnInScope(destination.scopeKey, queued, (current) => ({
          ...current,
          backendQueuePending: false,
          input: payload.input,
        }));
      } catch (error) {
        updateQueuedTurnInScope(destination.scopeKey, queued, (current) => ({
          ...current,
          backendQueuePending: false,
          manualReleaseRequired: true,
          errorMessage: error instanceof Error ? error.message : String(error),
        }));
      }
      return;
    }
    if (isCompactCommand) {
      await submitCompactThread();
      return;
    }
    if (mcpInventoryDetail) {
      showMcpInventory(mcpInventoryDetail);
      return;
    }
    if (lockCommandNote !== undefined) {
      await lockThreadFromCommand(lockCommandNote);
      return;
    }
    if (artifactCommand !== undefined) {
      consumeLocalCommandDraft();
      props.onOpenArtifactReviewer?.(artifactCommand.query || undefined);
      return;
    }

    if (shouldQueueThreadSubmit()) {
      if (
        activeTurnIdRef.current
        // A turn without its real id cannot be named, so the message queues.
        && !activeTurnIsUnnamed()
        && (mode === "steer" || mode === "interrupt")
      ) {
        const steering = steerCurrentDraft(
          mode === "interrupt" ? "now" : undefined,
        );
        if (steering) {
          await steering;
        }
      } else if (reviewCommand && isBareReviewCommand) {
        setReviewConfig(
          reviewConfig ??
            createReviewConfig({
              directory: props.directory,
              thread: props.thread,
            })
        );
        setSendError(undefined);
      } else if (reviewCommand) {
        if (imageAttachments.length > 0) {
          setSendError("/review does not accept image attachments.");
          return;
        }
        if (reviewWorkspaceSelectionRequired) {
          setReviewConfig(
            createReviewConfig({
              directory: props.directory,
              reviewCommand,
              thread: props.thread,
            })
          );
          setSendError("Choose a project to review.");
          return;
        }
        queueReviewCommand(
          withDefaultReviewAfterAction(reviewCommand),
          effectiveScheduledSendAt
            ? { scheduledSendAt: effectiveScheduledSendAt }
            : undefined,
        );
      } else if (effectiveScheduledSendAt) {
        const queued = queueCurrentDraft(
          { scheduledSendAt: effectiveScheduledSendAt },
        );
        if (queued) {
          await queued;
        }
      } else {
        // Ordinary replies enter the main-process FIFO immediately. The
        // renderer reserves a presentation slot while startTurn hands the
        // request to that queue, then records the registry entry id.
        const submittedScopeKey = composerScopeKey;
        const submittedSnapshot = latestDraftSnapshotRef.current.snapshot;
        setScheduledDraftSendAt(undefined);
        setScheduleArmed(true);
        resetComposerDraftAndState(submittedScopeKey);
        const payloadOrPromise = buildTurnPayload(
          canonicalDraft,
          imageAttachments,
          fileAttachments,
          skillTokens,
        );
        let payload: ComposerTurnPayload;
        if (isPromiseLike(payloadOrPromise)) {
          turnPayloadPreparationInFlightRef.current = true;
          updateSending(true);
          try {
            payload = await payloadOrPromise;
          } catch (error) {
            restoreSubmittedComposerDraftInScope(
              submittedScopeKey,
              submittedSnapshot,
            );
            if (activeComposerScopeKeyRef.current === submittedScopeKey) {
              updateSending(false);
              setSendError(error instanceof Error ? error.message : String(error));
            }
            return;
          } finally {
            turnPayloadPreparationInFlightRef.current = false;
          }
        } else {
          payload = payloadOrPromise;
        }
        if (payload.input.length > 0 && !props.disabled) {
          if (activeComposerScopeKeyRef.current === submittedScopeKey) {
            setSendError(undefined);
            updateSending(true);
          }
          const queueEntryId = createQueuedTurnId();
          // Remembered so editing the queued message turns Plan back on.
          const projectedPlan = planModeForSend("turn", planModeEnabled && supportsPlanMode);
          const backendQueueProjection: QueuedTurnDraft = {
            id: queueEntryId,
            backendQueuePending: true,
            queueEntryId,
            text: canonicalDraft,
            imageAttachments,
            fileAttachments,
            input: payload.input,
            ...(projectedPlan.collaborationMode
              ? { collaborationMode: projectedPlan.collaborationMode }
              : {}),
          };
          enqueueQueuedTurnInScope(
            submittedScopeKey,
            backendQueueProjection,
          );
          await sendThreadTurn(undefined, {
            backendQueueProjection: {
              queued: backendQueueProjection,
              scopeKey: submittedScopeKey,
              submittedSnapshot,
            },
            payload,
          });
        } else {
          restoreSubmittedComposerDraftInScope(
            submittedScopeKey,
            submittedSnapshot,
          );
        }
      }
      return;
    }

    if (reviewCommand) {
      if (isBareReviewCommand) {
        setReviewConfig(
          reviewConfig ??
            createReviewConfig({
              directory: props.directory,
              thread: props.thread,
            })
        );
        setSendError(undefined);
        return;
      }

      if (effectiveScheduledSendAt) {
        queueReviewCommand(withDefaultReviewAfterAction(reviewCommand), {
          scheduledSendAt: effectiveScheduledSendAt,
        });
        return;
      }

      // Unarmed schedule ("send now" on an edited scheduled review) — drop the
      // pending time before firing so it doesn't linger and re-arm the toggle.
      setScheduledDraftSendAt(undefined);
      setScheduleArmed(true);
      await submitReviewCommand(withDefaultReviewAfterAction(reviewCommand));
      return;
    }

    if (effectiveScheduledSendAt) {
      const queued = queueCurrentDraft({
        scheduledSendAt: effectiveScheduledSendAt,
      });
      if (queued) {
        await queued;
      }
      return;
    }

    if (props.disabled || !hasLiveComposerContent()) return;
    const hookDecision = options?.tokenMiserDecisionMade ? undefined : confirmTokenMiserSend({ kind: "turn" });
    if (hookDecision && !await hookDecision) return;

    // Unarmed schedule ("send now" on an edited scheduled message) — clear the
    // pending time so the toggle doesn't reappear after the immediate send.
    setScheduledDraftSendAt(undefined);
    setScheduleArmed(true);
    const submittedLaunchpad = props.launchpad && props.onMaterializeLaunchpad && !props.disabled
      ? { scopeKey: composerScopeKey, snapshot: beginLaunchpadSubmission(composerScopeKey) }
      : undefined;
    const payloadOrPromise = buildTurnPayload(
      canonicalDraft,
      imageAttachments,
      fileAttachments,
      skillTokens,
    );
    let payload: ComposerTurnPayload;
    if (!props.launchpad && (isPromiseLike(payloadOrPromise) || props.onBeforeStartTurn)) {
      const prepared = await prepareThreadTurnPayload(payloadOrPromise, options);
      if (!prepared) return;
      payload = prepared;
    } else if (isPromiseLike(payloadOrPromise)) {
      turnPayloadPreparationInFlightRef.current = true;
      updateSending(true);
      try {
        payload = await payloadOrPromise;
      } catch (error) {
        if (submittedLaunchpad) {
          restoreSubmittedComposerDraftInScope(submittedLaunchpad.scopeKey, submittedLaunchpad.snapshot);
        }
        updateSending(false);
        setSendError(error instanceof Error ? error.message : String(error));
        return;
      } finally {
        turnPayloadPreparationInFlightRef.current = false;
      }
    } else {
      payload = payloadOrPromise;
    }
    const collaborationMode = planModeForSend("turn", planModeEnabled && supportsPlanMode).collaborationMode;

    if (payload.input.length === 0 || props.disabled) {
      if (submittedLaunchpad) {
        restoreSubmittedComposerDraftInScope(submittedLaunchpad.scopeKey, submittedLaunchpad.snapshot);
      }
      updateSending(false);
      return;
    }

    setSendError(undefined);
    updateSending(true);

    if (props.launchpad && props.onMaterializeLaunchpad && submittedLaunchpad) {
      const submittedScopeKey = submittedLaunchpad.scopeKey;
      const submittedSnapshot = submittedLaunchpad.snapshot;
      props.onPendingStatusChange?.(
        props.launchpad.codexEnvironmentId &&
          selectedCodexEnvironment?.setupScript
          ? "Running environment setup"
          : collaborationMode
            ? "Planning"
            : "Thinking",
      );
      try {
        await props.onMaterializeLaunchpad(
          props.launchpad.directoryKey,
          payload.input,
          collaborationMode,
          undefined,
          // Scan the outgoing display text so the appended file
          // references also link their containing tracked repos.
          listDraftReferencedDirectories(payload.displayText, skillTokens)
            .map((directory) => directory.path)
            .filter((path): path is string => Boolean(path))
        );

        if (collaborationMode) {
          setPlanModeEnabled(false);
        }
      } catch (error) {
        restoreFailedLaunchpadDraft(error, submittedScopeKey, submittedSnapshot);
        props.onPendingStatusChange?.(undefined);
        if (!launchpadMaterializingRef.current
          && !(error instanceof LaunchpadStartupCancelledError)
          && !(error instanceof LaunchpadFirstTurnError)) {
          setSendError(error instanceof Error ? error.message : String(error));
        }
      } finally {
        updateSending(false);
      }
      return;
    }

    if (!props.thread || !props.desktopApi?.startTurn) {
      updateSending(false);
      return;
    }

    await sendThreadTurn(undefined, { payload });
  };

  const submitTurnRef = useRef(submitTurn);
  submitTurnRef.current = submitTurn;
  useEffect(() => {
    if (dictation.phase !== "idle") return;
    const pending = sendAfterDictationRef.current;
    sendAfterDictationRef.current = undefined;
    // A failed, empty or cancelled dictation leaves the draft for the
    // operator to check.
    if (!pending?.ready || dictation.error || pending.scopeKey !== composerScopeKey) return;
    void submitTurnRef.current(pending.mode, pending.options);
  }, [composerScopeKey, dictation.error, dictation.phase]);

  const stopTurn = async (): Promise<void> => {
    const turnId = activeTurnIdRef.current;
    const submittedScopeKey = composerScopeKey;
    const submittedScopeIsVisible = (): boolean =>
      activeComposerScopeKeyRef.current === submittedScopeKey;
    if (
      !props.thread ||
      !turnId ||
      !props.desktopApi?.interruptTurn ||
      interrupting
    ) {
      return;
    }

    setSendError(undefined);
    setInterrupting(true);
    props.onPendingStatusChange?.("Stopping");

    try {
      await props.desktopApi.interruptTurn({
        backend: props.thread.source,
        federationTarget: props.thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: props.thread.id,
        turnId,
      });
    } catch (error) {
      if (submittedScopeIsVisible()) {
        setInterrupting(false);
      }
      if (parseStaleInterruptError(error)) {
        globalQueuedTurnReleaseScopeKeys.delete(submittedScopeKey);
        props.onActiveTurnIdChange?.(undefined, { expectedTurnId: turnId, clearPendingStatus: true });
        if (submittedScopeIsVisible()) {
          queuedAutoReleaseAttemptIdRef.current = undefined;
          updateSending(false);
          setSteering(false);
          if (activeTurnIdRef.current === turnId) {
            updateActiveTurnId(undefined, { scopeKey: submittedScopeKey });
            props.onPendingStatusChange?.(undefined, { expectedTurnId: turnId });
          }
          setSendError(undefined);
        }
        return;
      }
      if (submittedScopeIsVisible()) {
        if (activeTurnIdRef.current === turnId) {
          props.onPendingStatusChange?.(
            props.pendingRequestActive
              ? "Waiting for approval"
              : props.pendingUserInputActive
                ? "Waiting for input"
                : "Thinking",
            { expectedTurnId: turnId },
          );
        }
        setSendError(error instanceof Error ? error.message : String(error));
      } else {
        props.onPendingStatusChange?.(undefined, {
          expectedTurnId: turnId,
          restoreActiveTurnStatus: true,
        });
      }
    }
  };

  const applySkill = (skill: AppServerSkillSummary): void => {
    if (!inputRef.current) {
      return;
    }

    const selectionStart = Math.min(
      inputRef.current.selectionStart ?? draft.length,
      draft.length,
    );
    const selectionEnd = Math.min(
      inputRef.current.selectionEnd ?? selectionStart,
      draft.length,
    );
    const trigger =
      findSkillTrigger(draft, selectionStart) ?? findSkillTrigger(draft, draft.length);
    if (!trigger) {
      return;
    }

    const before = draft.slice(0, trigger.start);
    const after = draft.slice(Math.max(trigger.end, selectionEnd));
    // Always leave one space after the chip — including at the end of the
    // draft — and park the caret after it, so typing straight on never
    // glues onto the chip's serialized form.
    const nextAfter = /^[^\S\r\n]/.test(after) ? after : ` ${after}`;
    const nextDraft = `${before}${nextAfter}`;
    const tokenIndex = before.length;
    const nextSelection = tokenIndex + 1;
    const nextSkillTokens = [
      ...adjustSkillTokenIndexesForTextChange({
        currentDraft: draft,
        nextDraft,
        skillTokens,
      }),
      createComposerSkillToken(skill, tokenIndex, props.skills),
    ];

    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: nextDraft,
      expectedSkillTokensSignature:
        getComposerSkillTokensSignature(nextSkillTokens),
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    flushSync(() => {
      setSkillTokens(nextSkillTokens);
      setDraft(nextDraft);
      setActiveSkillIndex(0);
    });
    requestAnimationFrame(() => {
      // Typing can beat this frame after the picker closes. A stale insertion
      // must not move the caret behind the operator's subsequent text.
      if (inputRef.current?.value !== nextDraft) return;
      inputRef.current.focus();
      inputRef.current.setSelectionRange(nextSelection, nextSelection);
    });
  };

  /**
   * Put a saved prompt's or recent message's canonical text where the
   * typed `/query` was. Text after the
   * query stays, chips included. The prompt's own chips come back through
   * the same hydration a restored draft uses, so a `$skill` saved in one
   * worktree finds the same skill in another by name. Nothing is sent.
   */
  const applySavedPrompt = (body: string, hasFields: boolean): void => {
    if (!inputRef.current) return;
    const selectionStart = Math.min(inputRef.current.selectionStart ?? draft.length, draft.length);
    const selectionEnd = Math.min(inputRef.current.selectionEnd ?? selectionStart, draft.length);
    const trigger = findSlashCommandTrigger(draft, selectionStart);
    if (!trigger) return;
    const afterStart = Math.max(trigger.end, selectionEnd);
    const after = draft.slice(afterStart);
    const canonicalAfter = serializeDraftWithSkillTokens(
      after,
      skillTokens
        .filter((token) => token.index >= afterStart)
        .map((token) => ({ ...token, index: token.index - afterStart })),
    );
    const canonicalNext = `${body}${canonicalAfter && !/^\s/.test(canonicalAfter) ? " " : ""}${canonicalAfter}`;
    const hydrated = hydrateComposerDraft(canonicalNext, props.skills, threadLinks, pullRequestLinks);
    const caret = hydrated.draft.length - after.length;
    // A saved prompt's first {{field}} is selected, so typing fills it in.
    // A recent message is what was sent; its braces are text.
    const field = hasFields ? firstPromptField(hydrated.draft, 0, caret) : undefined;
    slashPicker.fields.picked(field !== undefined);
    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: hydrated.draft,
      expectedSkillTokensSignature: getComposerSkillTokensSignature(hydrated.skillTokens),
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    // A prompt that itself starts with a command (`/code-review …`) would
    // reopen the picker around the inserted text.
    const lingeringTrigger = findSlashCommandTrigger(hydrated.draft, caret);
    flushSync(() => {
      setComposerDraftFromCanonical(canonicalNext);
      setSelectedSlashId(undefined);
      setDismissedAutocompleteKey(
        lingeringTrigger
          ? `slash:${lingeringTrigger.start}:${lingeringTrigger.end}:/${lingeringTrigger.query}`
          : undefined,
      );
    });
    requestAnimationFrame(() => {
      if (inputRef.current?.value !== hydrated.draft) return;
      inputRef.current.focus();
      inputRef.current.setSelectionRange(field?.start ?? caret, field?.end ?? caret);
    });
  };

  const applySlashCommand = (command: SlashCommandSuggestion): void => {
    if (!inputRef.current) {
      return;
    }

    if (command.promptBody !== undefined) {
      applySavedPrompt(command.promptBody, command.savedPrompt !== undefined);
      return;
    }

    if (command.id === "review-current") {
      enterReviewComposer();
      return;
    }

    if (command.id === "artifact-review") {
      consumeLocalCommandDraft();
      setDismissedAutocompleteKey(undefined);
      props.onOpenArtifactReviewer?.();
      return;
    }

    // Picking a command inserts it, even while a turn runs. Queueing here
    // would send the partial text the operator typed ("/code"), not the
    // command they picked; the next Enter queues the completed command.
    const selectionStart = Math.min(
      inputRef.current.selectionStart ?? draft.length,
      draft.length,
    );
    const selectionEnd = Math.min(
      inputRef.current.selectionEnd ?? selectionStart,
      draft.length,
    );
    const trigger = findSlashCommandTrigger(draft, selectionStart);
    if (!trigger) {
      return;
    }

    const before = draft.slice(0, trigger.start);
    const after = draft.slice(Math.max(trigger.end, selectionEnd));
    const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
    const nextDraft = `${before}${command.insertText}${needsTrailingSpace ? " " : ""}${after}`;
    const nextSelection = before.length + command.insertText.length + (needsTrailingSpace ? 1 : 0);
    const nextSkillTokens = adjustSkillTokenIndexesForTextChange({
      currentDraft: draft,
      nextDraft,
      skillTokens,
    });

    // Same protected-update dance as applySkill / applyDirectoryReference:
    // the editability sync in ComposerTiptapInput re-emits the editor's
    // (still pre-insert) content through onChange before the external-value
    // sync applies the new draft. The pending-programmatic guard in
    // handleComposerChange swallows that stale replay so the two sides
    // can't ping-pong.
    pendingProgrammaticComposerChangeRef.current = {
      expectedDraft: nextDraft,
      expectedSkillTokensSignature:
        getComposerSkillTokensSignature(nextSkillTokens),
      staleDraft: draft,
      staleSkillTokensSignature: getComposerSkillTokensSignature(skillTokens),
    };
    // The caret lives in a ref, so the commit below re-renders with the
    // PRE-insert caret still inside the inserted "/command" text — that
    // prefix is itself a valid slash trigger, which would keep the popover
    // open until the next interaction. Dismiss that phantom trigger's key;
    // the dismissal self-clears as soon as the trigger key changes.
    const lingeringTrigger = findSlashCommandTrigger(
      nextDraft,
      Math.min(selectionStart, nextDraft.length),
    );
    flushSync(() => {
      setSkillTokens(nextSkillTokens);
      setDraft(nextDraft);
      setSelectedSlashId(undefined);
      setDismissedAutocompleteKey(
        lingeringTrigger
          ? `slash:${lingeringTrigger.start}:${lingeringTrigger.end}:/${lingeringTrigger.query}`
          : undefined,
      );
    });
    requestAnimationFrame(() => {
      // Typing can beat this frame after the picker closes. A stale insertion
      // must not move the caret behind the operator's subsequent text.
      if (inputRef.current?.value !== nextDraft) return;
      inputRef.current.focus();
      inputRef.current.setSelectionRange(nextSelection, nextSelection);
    });
  };

  const applyDirectoryReference = (
    directory: Pick<NavigationDirectorySummary, "label" | "path"> & {
      kind?: string;
      shortLabel?: string;
    },
  ): void => {
    if (!directory.path) return;
    inputRef.current?.replaceReference("@", [createComposerAtReferenceToken(directory, 0)]);
    setActiveDirectoryRefIndex(0);
  };

  const applyHashReference = (
    createToken: (index: number) => ComposerSkillToken,
  ): void => {
    inputRef.current?.replaceReference("#", [createToken(0)]);
    clearHashReferenceSelection();
  };

  const applyEmojiShortcode = (emoji: string): void => {
    inputRef.current?.replaceEmojiTrigger(emoji);
    emojiAutocomplete.setActiveIndex(0);
  };

  /**
   * "@ → Add directory…" / "+"-menu action: run the OS picker (which also
   * registers the pick as a tracked directory, without navigating) and
   * mint the returned directory as a chip. The trigger is recomputed
   * inside `applyDirectoryReference` AFTER the dialog resolves, with a
   * caret fallback for the no-trigger paths.
   */
  const applyPickedDirectoryReference = async (): Promise<void> => {
    const picked = await props.onPickDirectoryForReference?.();
    if (!picked?.path) {
      return;
    }
    applyDirectoryReference(picked);
  };

  /** Drop the `@query` an autocomplete pick would have replaced. */
  const removeReferenceTrigger = (): void => {
    inputRef.current?.replaceReference("@", []);
    setActiveDirectoryRefIndex(0);
  };

  const applyFileReferences = (paths: string[]): void => {
    if (!inputRef.current || paths.length === 0) return;

    inputRef.current.replaceReference("@", paths.map((path) =>
      createComposerFileToken({ label: fileLabelFromPath(path), path }, 0),
    ));
    setActiveDirectoryRefIndex(0);

    // Feed the reference picker's Files tab — fire-and-forget.
    void props.desktopApi
      ?.recordRecentFileReferences?.({
        federationTarget: filesystemFederationTarget,
        paths,
      })
      ?.catch(() => undefined);
  };

  /** "@ → Add file…" action: OS file picker → file-reference chips. */
  const applyPickedFileReferences = async (): Promise<void> => {
    if (filesystemFederationTarget && !canPushRemoteFiles) {
      return;
    }
    const result = await props.desktopApi?.pickFileFromDisk?.();
    if (!result || result.canceled || result.paths.length === 0) {
      return;
    }
    if (filesystemFederationTarget) {
      // An inline chip would have to wait for the copy before it has a path
      // to name, so a remote thread's picked files join the tray instead,
      // and the `@` query that opened the menu goes away as a chip's would.
      removeReferenceTrigger();
      startRemoteFileUploads(result.paths);
      return;
    }
    applyFileReferences(result.paths);
  };

  const applyDirectoryReferenceChips = (
    directories: { label: string; path: string }[],
  ): void => {
    if (directories.length === 0) return;
    inputRef.current?.replaceReference("@", directories.map((directory) =>
      createComposerDirectoryToken(directory, 0),
    ));
    setActiveDirectoryRefIndex(0);
  };

  /**
   * Combined "+ Add file or directory…" picker (macOS only): one OS
   * dialog returns a mix of files and directories. Files land in the
   * attachment tray (the "+ flow attaches" rule); directories are
   * registered as tracked directories (non-fatal — the send-time attach
   * re-registers anyway) and minted as reference chips. The tray attach
   * runs first because it snapshots the current draft, which the chip
   * mint is about to rewrite.
   */
  const applyPickedReferencesFromDisk = async (): Promise<void> => {
    if (filesystemFederationTarget) {
      return;
    }
    const result = await props.desktopApi?.pickReferenceFromDisk?.();
    if (!result || result.canceled || result.entries.length === 0) {
      return;
    }
    const filePaths = result.entries
      .filter((entry) => entry.kind === "file")
      .map((entry) => entry.path);
    const directoryPaths = result.entries
      .filter((entry) => entry.kind === "directory")
      .map((entry) => entry.path);
    if (filePaths.length > 0) {
      attachFilePaths(filePaths);
    }
    for (const directoryPath of directoryPaths) {
      void props.desktopApi
        ?.registerDirectoryFromDisk?.({ path: directoryPath })
        ?.then((response) => {
          if (response && !response.ok) {
            console.warn(
              `Could not register picked directory ${directoryPath}: ${response.message}`,
            );
          }
        })
        .catch(() => undefined);
    }
    if (directoryPaths.length > 0) {
      applyDirectoryReferenceChips(
        directoryPaths.map((directoryPath) => ({
          label: fileLabelFromPath(directoryPath),
          path: directoryPath,
        })),
      );
    }
  };

  /**
   * Load the reference picker's Files tab from the main process. Called
   * on every picker open. Recents are scoped to one filesystem authority;
   * switching owner or a failed read clears the list instead of retaining
   * paths sourced from another machine.
   */
  const refreshRecentFileReferences = async (): Promise<void> => {
    const requestedAuthorityKey = filesystemAuthorityKey;
    setRecentFileReferenceState({
      authorityKey: requestedAuthorityKey,
      files: [],
    });
    try {
      const response = await props.desktopApi?.listRecentFileReferences?.({
        federationTarget: filesystemFederationTarget,
      });
      if (recentFileAuthorityKeyRef.current === requestedAuthorityKey) {
        setRecentFileReferenceState({
          authorityKey: requestedAuthorityKey,
          files: response?.files ?? [],
        });
      }
    } catch {
      if (recentFileAuthorityKeyRef.current === requestedAuthorityKey) {
        setRecentFileReferenceState({
          authorityKey: requestedAuthorityKey,
          files: [],
        });
      }
    }
  };

  const removeImageAttachment = (id: string): void => {
    const nextAttachments = imageAttachments.filter(
      (attachment) => attachment.id !== id,
    );
    setImageAttachments(nextAttachments);
    saveComposerDraftSnapshot(composerScopeKey, {
      draft,
      editorDocument,
      imageAttachments: nextAttachments,
      fileAttachments,
      skillTokens,
    });
    persistLaunchpadImageAttachments(nextAttachments);
  };

  const removeFileAttachment = (id: string): void => {
    const nextAttachments = fileAttachments.filter(
      (attachment) => attachment.id !== id,
    );
    setFileAttachments(nextAttachments);
    saveComposerDraftSnapshot(composerScopeKey, {
      draft,
      editorDocument,
      imageAttachments,
      fileAttachments: nextAttachments,
      skillTokens,
    });
    persistLaunchpadImageAttachments(imageAttachments, nextAttachments);
  };

  const persistLaunchpadImageAttachments = (
    attachments: ComposerImageAttachment[],
    files: ComposerFileAttachment[] = fileAttachments,
  ): void => {
    if (!props.launchpad || !props.onUpdateLaunchpad) {
      return;
    }

    void props.onUpdateLaunchpad(props.launchpad.directoryKey, {
      imageAttachments: attachments.length > 0 ? attachments : undefined,
      fileAttachments: files.length > 0 ? files : undefined,
      prompt: canonicalDraft,
    });
  };

  const showComposerNotice = (
    notice: Omit<AppNoticeToastNotice, "id" | "transientSlot">,
  ): void => {
    props.onShowNotice?.({
      id: `composer-notice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ...notice,
      tone: notice.tone ?? "warning",
      transientSlot: "composer",
    });
  };

  /**
   * Apply image-support + attachment-limit policy to a freshly pasted/dropped
   * batch. Returns the subset that should be attached, or `null` to reject the
   * whole batch. Surfaces a toast for every rejection (non-vision model) and
   * whenever the per-message limit clamps or blocks the batch.
   */
  const gateImageFilesForAttachment = (
    files: ComposerImageFile[],
  ): ComposerImageFile[] | null => {
    if (!imagesSupported) {
      showComposerNotice({
        title: "Images not supported",
        message: `${imagesUnsupportedLabel} doesn't support image attachments.`,
      });
      return null;
    }

    const remaining = MAX_COMPOSER_IMAGE_ATTACHMENTS - imageAttachments.length;
    if (remaining <= 0) {
      showComposerNotice({
        title: "Attachment limit reached",
        message: `You can attach up to ${MAX_COMPOSER_IMAGE_ATTACHMENTS} images per message.`,
      });
      return null;
    }

    if (files.length > remaining) {
      showComposerNotice({
        title: "Attachment limit reached",
        message: `You can attach up to ${MAX_COMPOSER_IMAGE_ATTACHMENTS} images per message.`,
      });
      return files.slice(0, remaining);
    }

    return files;
  };

  /**
   * Add path-only file attachments to the tray. Shared by drop/paste
   * (after `attachFiles` resolves each File's path) and the "+"-menu
   * "Add file…" picker (which already has paths). Dedupes against the
   * pills already in the tray, caps the total, and persists the snapshot.
   * Toasts once per batch when the cap clamps it.
   */
  const attachFilePaths = (paths: string[]): void => {
    const resolved: ComposerFileAttachment[] = [];
    const seenPaths = new Set(fileAttachments.map((attachment) => attachment.path));
    for (const path of paths) {
      if (!path || seenPaths.has(path)) {
        continue;
      }
      seenPaths.add(path);
      resolved.push({
        id: `${path}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
        label: fileLabelFromPath(path),
        path,
      });
    }
    if (resolved.length === 0) {
      return;
    }

    const remaining = MAX_COMPOSER_FILE_ATTACHMENTS - fileAttachments.length;
    if (resolved.length > remaining) {
      showComposerNotice({
        title: "Attachment limit reached",
        message: `You can attach up to ${MAX_COMPOSER_FILE_ATTACHMENTS} files per message.`,
      });
    }
    const accepted = resolved.slice(0, Math.max(0, remaining));
    if (accepted.length === 0) {
      return;
    }

    const nextAttachments = [...fileAttachments, ...accepted];
    setFileAttachments(nextAttachments);
    saveComposerDraftSnapshot(composerScopeKey, {
      draft,
      editorDocument,
      imageAttachments,
      fileAttachments: nextAttachments,
      skillTokens,
    });
    persistLaunchpadImageAttachments(imageAttachments, nextAttachments);

    // Feed the reference picker's Files tab — fire-and-forget.
    void props.desktopApi
      ?.recordRecentFileReferences?.({
        federationTarget: filesystemFederationTarget,
        paths: accepted.map((attachment) => attachment.path),
      })
      ?.catch(() => undefined);
  };

  /**
   * Turn dropped/pasted non-image Files into path-only file attachments.
   * Resolves each path via Electron's webUtils bridge (contents are never
   * read) and hands off to `attachFilePaths` for dedupe/cap/persist.
   * Toasts once per batch for unresolvable paths.
   */
  const attachFiles = (files: File[]): void => {
    if (filesystemFederationTarget && !canPushRemoteFiles) {
      showRemoteFilePushRefusal();
      return;
    }
    let unresolvedCount = 0;
    const paths: string[] = [];
    for (const file of files) {
      const path = props.desktopApi?.getPathForFile?.(file) ?? "";
      if (!path) {
        unresolvedCount += 1;
        continue;
      }
      paths.push(path);
    }

    if (unresolvedCount > 0) {
      showComposerNotice({
        title: "File path unavailable",
        message: "Could not resolve a path for the dropped file.",
      });
    }
    if (filesystemFederationTarget) {
      startRemoteFileUploads(paths);
      return;
    }
    attachFilePaths(paths);
  };

  const showRemoteFilePushRefusal = (): void => {
    const refusal = remoteFilePushTarget
      && describeRemoteFilePushRefusal(remoteFilePushTarget);
    showComposerNotice(refusal ?? {
      title: "Local files unavailable",
      message: REMOTE_NATIVE_PICKER_TOOLTIP,
    });
  };

  /**
   * Copy files from this machine to the remote thread's owner. Each one shows
   * as an uploading pill and joins the tray, at the owner's path, once the
   * copy lands. Shares the tray's per-message cap.
   */
  const startRemoteFileUploads = (paths: string[]): void => {
    const pending = new Set([
      ...remoteFileUploads.uploads.map((upload) => upload.sourcePath),
      ...fileAttachments.flatMap((attachment) => {
        const source = remoteCopySourcesRef.current.get(attachment.path);
        return source ? [source] : [];
      }),
    ]);
    const fresh = [...new Set(paths)].filter((path) => path && !pending.has(path));
    if (fresh.length === 0) {
      return;
    }
    const remaining = MAX_COMPOSER_FILE_ATTACHMENTS
      - fileAttachments.length
      - remoteFileUploads.uploads.length;
    if (fresh.length > remaining) {
      showComposerNotice({
        title: "Attachment limit reached",
        message: `You can attach up to ${MAX_COMPOSER_FILE_ATTACHMENTS} files per message.`,
      });
    }
    remoteFileUploads.start(
      fresh.slice(0, Math.max(0, remaining)).map((path) => ({
        label: fileLabelFromPath(path),
        sourcePath: path,
      })),
    );
  };

  /** "+"-menu "Add file…" action: OS file picker → tray pills. */
  const attachPickedFilesToTray = async (): Promise<void> => {
    if (filesystemFederationTarget && !canPushRemoteFiles) {
      return;
    }
    const result = await props.desktopApi?.pickFileFromDisk?.();
    if (!result || result.canceled || result.paths.length === 0) {
      return;
    }
    if (filesystemFederationTarget) {
      startRemoteFileUploads(result.paths);
      return;
    }
    attachFilePaths(result.paths);
  };

  const handlePaste = (event: ClipboardEvent<HTMLElement>): void => {
    // Browser DataTransfer always exposes getData. A few renderer tests use a
    // deliberately file-only clipboard stub, so keep that path compatible too.
    const pastedText = typeof event.clipboardData.getData === "function"
      ? event.clipboardData.getData("text/plain").trim()
      : "";
    if (mayContainLinearPastedImages(pastedText)) {
      // The text pastes as usual; its images follow once they download.
      void attachLinearPastedImages(pastedText);
    }

    const { images: pastedFiles, files: pastedNonImageFiles, readMs } =
      getComposerFilesFromDataTransfer(event.clipboardData);
    if (pastedFiles.length === 0 && pastedNonImageFiles.length === 0) {
      return;
    }

    event.preventDefault();
    setSendError(undefined);
    if (pastedNonImageFiles.length > 0) {
      attachFiles(pastedNonImageFiles);
    }
    if (pastedFiles.length === 0) {
      return;
    }
    const accepted = gateImageFilesForAttachment(pastedFiles);
    if (!accepted || accepted.length === 0) {
      return;
    }
    void attachImages(accepted, readMs);
  };

  /**
   * Text copied from Linear names its images by a link that expires five
   * minutes after the copy. Main fetches a link that is still valid and reads
   * an expired one through the Linear connection, and the images join the
   * tray of the composer the text was pasted into. A thread switch before
   * they arrive drops them.
   */
  const attachLinearPastedImages = async (text: string): Promise<void> => {
    const fetchImages = props.desktopApi?.fetchLinearPastedImages;
    if (!fetchImages || !imagesSupported || !hasLinearPastedImages(text)) return;
    const pasteScope = pasteScopeRef.current;
    // Hold Send while they download, as a pasted screenshot does while it
    // resizes; otherwise a quick Enter sends the text without them.
    // `attachImages` takes over the hold synchronously once they arrive.
    const destination = getLaunchpadComposerDestination(draftStore, pasteScope.key);
    updatePendingImageBatches(destination, 1);
    let response: Awaited<ReturnType<typeof fetchImages>>;
    try {
      response = await requestLinearPastedImages(fetchImages, text);
    } finally {
      updatePendingImageBatches(destination, -1);
    }
    if (pasteScopeRef.current.key !== pasteScope.key) return;
    const outcome = readLinearPastedImagesResponse(response);
    if (!outcome) return;
    if (outcome.notice) showComposerNotice(outcome.notice);
    if (outcome.files.length === 0) return;
    const accepted = gateImageFilesForAttachment(outcome.files);
    if (!accepted || accepted.length === 0) return;
    await attachImages(accepted, outcome.decodeMs);
  };

  const handleDragOver = (event: DragEvent<HTMLElement>): void => {
    if (!hasAnyFiles(event.dataTransfer)) {
      return;
    }

    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDrop = (event: DragEvent<HTMLElement>): void => {
    const { images: droppedFiles, files: droppedNonImageFiles, readMs } =
      getComposerFilesFromDataTransfer(event.dataTransfer);
    if (droppedFiles.length === 0 && droppedNonImageFiles.length === 0) {
      return;
    }

    event.preventDefault();
    setSendError(undefined);
    if (droppedNonImageFiles.length > 0) {
      attachFiles(droppedNonImageFiles);
    }
    if (droppedFiles.length === 0) {
      return;
    }
    const accepted = gateImageFilesForAttachment(droppedFiles);
    if (!accepted || accepted.length === 0) {
      return;
    }
    void attachImages(accepted, readMs);
  };

  const attachImages = async (files: ComposerImageFile[], transferMs: number): Promise<void> => {
    const pasteScope = pasteScopeRef.current;
    const destination = getLaunchpadComposerDestination(draftStore, pasteScope.key);
    const pasteDraft = draft;
    const pasteEditorDocument = editorDocument;
    const pasteImageAttachments = imageAttachments;
    const pasteFileAttachments = fileAttachments;
    updatePendingImageBatches(destination, 1);

    try {
      const nextAttachments = await Promise.all(
        files.map(async ({ file, type }, index) => {
          const fallbackName = formatPastedImageName(type, index);
          const preservedType = await getAnimationPreservingImageType(file, type);
          if (preservedType) {
            // Animations skip normalization, so they have no
            // measured dimensions — the card shows only the size chip for them.
            return {
              id: `pasted-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
              name: file.name || fallbackName,
              size: file.size,
              type: preservedType,
              url: await readFileAsImageDataUrl(file, preservedType),
            };
          }

          const normalized = await normalizeImageFile(file, {
            preserveOriginalIfLarger: filesystemFederationTarget?.scope === "remote",
            fallback: props.desktopApi?.normalizeImageForUpload,
            maxPatchCount: props.pastedImageMaxPatches,
            sourceMimeType: type,
          });
          void props.desktopApi?.recordImageUploadNormalization?.({
            timing: normalized.timing ? { ...normalized.timing, transferMs } : undefined,
            fileName: file.name || fallbackName,
            original: {
              height: normalized.original.height,
              mimeType: normalized.original.mimeType,
              size: normalized.original.size,
              width: normalized.original.width,
            },
            normalized: {
              height: normalized.height,
              mimeType: normalized.mimeType,
              size: normalized.size,
              width: normalized.width,
            },
            path: normalized.conversionPath,
            resized:
              normalized.original.width !== normalized.width ||
              normalized.original.height !== normalized.height,
          });
          return {
            id: `pasted-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
            name: file.name || fallbackName,
            size: normalized.size,
            type: normalized.mimeType,
            url: normalized.dataUrl,
            width: normalized.width,
            height: normalized.height,
          };
        })
      );

      const targetScopeKey = destination.scopeKey;
      if (targetScopeKey !== pasteScope.key || activeComposerScopeKeyRef.current !== targetScopeKey) {
        const saved = draftStore.get(targetScopeKey) ?? (targetScopeKey !== pasteScope.key
          ? createEmptyComposerDraftSnapshot()
          : {
              draft: pasteDraft,
              editorDocument: pasteEditorDocument,
              imageAttachments: pasteImageAttachments,
              fileAttachments: pasteFileAttachments,
              skillTokens,
            });
        // Drop exact duplicates against the background scope's own attachments
        // (no toast — this composer isn't the one on screen).
        const { unique } = partitionNewImageAttachments(
          saved.imageAttachments,
          nextAttachments,
          getImageSignature,
        );
        const nextSnapshot = {
          draft: saved.draft,
          editorDocument: saved.editorDocument,
          imageAttachments: [...saved.imageAttachments, ...unique].slice(
            0,
            MAX_COMPOSER_IMAGE_ATTACHMENTS,
          ),
          fileAttachments: saved.fileAttachments,
          skillTokens: saved.skillTokens,
        };
        saveComposerDraftSnapshot(targetScopeKey, nextSnapshot);
        persistLaunchpadDraftSnapshot(targetScopeKey, nextSnapshot);
        notifyLaunchpadDraftHandoff(draftStore, targetScopeKey);
        return;
      }

      // Reject exact-duplicate pastes so the same image can't stack up. Toast
      // off the snapshot captured when this paste started — accurate for the
      // sequential paste-the-same-image case — then re-check against the
      // freshest snapshot below for the rare paste race.
      const { unique, duplicateCount } = partitionNewImageAttachments(
        pasteImageAttachments,
        nextAttachments,
        getImageSignature,
      );
      if (duplicateCount > 0) {
        showComposerNotice({
          title: "Image already attached",
          message:
            duplicateCount === 1
              ? "That image is already attached to this message."
              : `${duplicateCount} of those images are already attached to this message.`,
        });
      }
      if (unique.length === 0) {
        return;
      }

      // Re-run de-dup and the cap against the latest snapshot (not the one
      // captured when this paste began) so concurrent normalizations cannot
      // add a duplicate or exceed the limit. Update the ref synchronously so
      // the next completion sees this one before React commits the state.
      const latestSnapshot = latestDraftSnapshotRef.current.snapshot;
      const { unique: freshlyUnique } = partitionNewImageAttachments(
        latestSnapshot.imageAttachments,
        unique,
        getImageSignature,
      );
      const mergedAttachments = [
        ...latestSnapshot.imageAttachments,
        ...freshlyUnique,
      ].slice(0, MAX_COMPOSER_IMAGE_ATTACHMENTS);
      // Read file pills from the latest snapshot ref, not the paste-time
      // closure — a mixed drop attaches files synchronously before this
      // async image path lands, and the stale list would wipe them.
      const latestFileAttachments =
        latestSnapshot.fileAttachments ?? pasteFileAttachments;
      const nextSnapshot = {
        ...latestSnapshot,
        imageAttachments: mergedAttachments,
        fileAttachments: latestFileAttachments,
      };
      latestDraftSnapshotRef.current = {
        scopeKey: pasteScope.key,
        snapshot: nextSnapshot,
      };
      setImageAttachments(mergedAttachments);
      saveComposerDraftSnapshot(pasteScope.key, nextSnapshot);
      persistLaunchpadImageAttachments(mergedAttachments, latestFileAttachments);
    } catch (error) {
      if (activeComposerScopeKeyRef.current !== pasteScope.key) {
        return;
      }

      setSendError(
        error instanceof Error ? error.message : "The pasted image could not be read."
      );
    } finally {
      updatePendingImageBatches(destination, -1);
    }
  };

  const handleLaunchpadPatch = (
    patch: Partial<
      Pick<
        NavigationLaunchpadDraft,
        | "backend"
        | "codexModelProviderId"
        | "codexSkillProfileId"
        | "executionMode"
        | "model"
        | "reasoningEffort"
        | "serviceTier"
        | "fastMode"
        | "cyberAccessProgram"
        | "workMode"
        | "acpRuntime"
        | "branchName"
        | "codexEnvironmentId"
        | "codexEnvironmentExecutionTarget"
        | "codexEnvironmentActionId"
      >
    >,
    options?: {
      /**
       * The change came from the open model panel, where the next choice
       * is often the model or effort. Leave focus there: sending it to
       * the prompt moves focus out of the panel, which closes it.
       */
      keepFocus?: boolean;
      explicitModelSelection?: boolean;
    },
  ): void => {
    if (!props.launchpad || !props.onUpdateLaunchpad) {
      return;
    }

    setSendError(undefined);
    void props.onUpdateLaunchpad(
      props.launchpad.directoryKey,
      {
        imageAttachments:
          imageAttachments.length > 0 ? imageAttachments : undefined,
        fileAttachments:
          fileAttachments.length > 0 ? fileAttachments : undefined,
        prompt: canonicalDraft,
        ...patch,
      },
      {
        stickySettingsChanged: true,
        ...(options?.explicitModelSelection ? { explicitModelSelection: true } : {}),
        ...(filesystemFederationTarget ? { owner: filesystemFederationTarget } : {}),
      },
    );
    if (options?.keepFocus) return;
    window.setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  };

  const changeAgentThread = async (agentThread: boolean): Promise<void> => {
    if (props.launchpad) {
      if (!props.onUpdateLaunchpad) {
        return;
      }
      setAgentThreadSaving(true);
      setAgentThreadError(undefined);
      try {
        await props.onUpdateLaunchpad(props.launchpad.directoryKey, {
          agent: agentThread ? createDesktopAgentThread() : undefined,
        });
      } catch (error) {
        setAgentThreadError(error instanceof Error ? error.message : String(error));
      } finally {
        setAgentThreadSaving(false);
      }
      return;
    }

    const thread = props.thread;
    if (
      !thread ||
      !props.desktopApi?.setThreadAgent
    ) {
      return;
    }

    setAgentThreadSaving(true);
    setAgentThreadError(undefined);
    try {
      await props.desktopApi.setThreadAgent({
        backend: thread.source,
        federationTarget: thread.federation?.ref.target ?? rendererFederationTarget,
        threadId: thread.id,
        agent: agentThread ? (thread.agent ?? createDesktopAgentThread()) : null,
      });
      await props.onRefreshNavigation?.();
    } catch (error) {
      setAgentThreadError(error instanceof Error ? error.message : String(error));
    } finally {
      setAgentThreadSaving(false);
    }
  };

  const changeMonitorJobSuggestions = async (enabled: boolean | null): Promise<void> => {
    const thread = props.thread;
    if (!thread || !props.desktopApi?.setThreadMonitorJobSuggestions) return;
    setAgentThreadSaving(true);
    setAgentThreadError(undefined);
    try {
      await props.desktopApi.setThreadMonitorJobSuggestions({
        backend: thread.source,
        threadId: thread.id,
        enabled,
      });
      await props.onRefreshNavigation?.();
    } catch (error) {
      setAgentThreadError(error instanceof Error ? error.message : String(error));
    } finally {
      setAgentThreadSaving(false);
    }
  };

  const setJobMonitorCreation = threadJobMonitorControl(props.desktopApi, props.thread, rendererFederationTarget);
  const changeJobMonitorCreation = async (enabled: boolean): Promise<void> => {
    if (!setJobMonitorCreation) return;
    setAgentThreadSaving(true);
    setJobMonitorCreationError(undefined);
    try {
      await setJobMonitorCreation(enabled);
      await props.onRefreshNavigation?.().catch(() => undefined);
    } catch (error) {
      setJobMonitorCreationError(error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      setAgentThreadSaving(false);
    }
  };

  // Per-thread Token Miser override. A launchpad persists the choice before
  // materialization; an existing thread writes it to the thread overlay.
  const changeTokenMiser = async (enabled: boolean | null): Promise<void> => {
    const launchpad = props.launchpad;
    if (launchpad && props.onUpdateLaunchpad) {
      setAgentThreadSaving(true);
      setAgentThreadError(undefined);
      try {
        await props.onUpdateLaunchpad(launchpad.directoryKey, {
          tokenMiserEnabled: enabled ?? undefined,
        });
      } catch (error) {
        setAgentThreadError(error instanceof Error ? error.message : String(error));
      } finally {
        setAgentThreadSaving(false);
      }
      return;
    }
    const thread = props.thread;
    if (!thread || !props.desktopApi?.setThreadTokenMiser) {
      return;
    }
    setAgentThreadSaving(true);
    setAgentThreadError(undefined);
    try {
      await props.desktopApi.setThreadTokenMiser({
        backend: thread.source,
        federationTarget: thread.federation?.ref.target ?? rendererFederationTarget,
        threadId: thread.id,
        enabled,
      });
      await props.onRefreshNavigation?.();
    } catch (error) {
      setAgentThreadError(error instanceof Error ? error.message : String(error));
    } finally {
      setAgentThreadSaving(false);
    }
  };

  useEffect(() => {
    const launchpad = props.launchpad;
    const backend = launchpad?.backend;
    if (!launchpad || !backend?.startsWith("acp:")) {
      activeAcpLaunchpadRefreshKeyRef.current = undefined;
      return;
    }

    const refreshKey = `${launchpad.directoryKey}:${backend}`;
    if (activeAcpLaunchpadRefreshKeyRef.current === refreshKey) {
      return;
    }
    activeAcpLaunchpadRefreshKeyRef.current = refreshKey;
    const adoptRefreshedDefault =
      pendingProviderSelectionKeyRef.current === refreshKey;
    const automaticModel = launchpad.model;
    const automaticReasoningEffort = launchpad.reasoningEffort;
    if (adoptRefreshedDefault) {
      pendingProviderSelectionKeyRef.current = undefined;
    }

    let cancelled = false;
    void Promise.resolve(props.onProviderSelected?.(backend)).then(
      async (refreshedBackend) => {
        if (cancelled || !refreshedBackend || !props.onUpdateLaunchpad) {
          return;
        }
        const latestLaunchpad = latestLaunchpadRef.current;
        if (
          latestLaunchpad?.directoryKey !== launchpad.directoryKey ||
          latestLaunchpad.backend !== backend
        ) {
          return;
        }

        const shouldAdoptRefreshedDefault =
          adoptRefreshedDefault
          && latestLaunchpad.model === automaticModel
          && latestLaunchpad.reasoningEffort === automaticReasoningEffort;
        const refreshedModels = refreshedBackend.launchpadOptions?.models ?? [];
        const configuredDefaults = filesystemFederationTarget?.scope === "remote"
          ? refreshedBackend.modelDefaults
          : props.providerModelDefaults?.[backend];
        const configuredModelOption = findModelOption(refreshedModels, configuredDefaults?.model);
        const nextModelOption =
          (shouldAdoptRefreshedDefault
            ? configuredModelOption
            : findModelOption(refreshedModels, latestLaunchpad.model)) ??
          getDefaultModelOption(refreshedBackend);
        if (!nextModelOption) {
          return;
        }
        const configuredReasoningEffort =
          configuredDefaults?.reasoningEffortsByModel[nextModelOption.id];
        const refreshedReasoningEfforts = getReasoningEffortsForModel(
          refreshedBackend,
          nextModelOption,
        );
        const nextReasoningEffort = nextModelOption.supportsReasoning
          ? shouldAdoptRefreshedDefault
            ? configuredReasoningEffort
              && refreshedReasoningEfforts.includes(configuredReasoningEffort)
                ? configuredReasoningEffort
                : getDefaultReasoningEffort(refreshedBackend, nextModelOption)
            : getReasoningEffortValue(
                refreshedBackend,
                nextModelOption,
                latestLaunchpad.reasoningEffort,
              )
          : undefined;
        if (
          latestLaunchpad.model === nextModelOption.id &&
          latestLaunchpad.reasoningEffort === nextReasoningEffort
        ) {
          return;
        }

        await props.onUpdateLaunchpad(
          latestLaunchpad.directoryKey,
          {
            model: nextModelOption.id,
            reasoningEffort: nextReasoningEffort,
          },
          {
            stickySettingsChanged: true,
            ...(filesystemFederationTarget ? { owner: filesystemFederationTarget } : {}),
          },
        );
      },
    );

    return () => {
      cancelled = true;
    };
  }, [
    props.launchpad?.backend,
    props.launchpad?.directoryKey,
    props.onProviderSelected,
    props.onUpdateLaunchpad,
    props.providerModelDefaults,
    filesystemFederationTarget?.scope,
  ]);

  // Runs the selected command (the row's ▶), or the one a ⋮ command row's ▶
  // names, without making it the selection.
  const runThreadCodexEnvironmentAction = async (
    chosenAction: (typeof threadCodexEnvironmentActions)[number] | undefined = selectedThreadCodexAction,
  ): Promise<void> => {
    if (
      configurationReadOnly ||
      !props.thread ||
      !props.desktopApi?.runCodexEnvironmentAction ||
      !chosenAction
    ) {
      return;
    }

    const thread = props.thread;
    const submittedScopeKey = composerScopeKey;
    const action = chosenAction;
    const startingKey = { actionId: action.id, backend: thread.source, threadId: thread.id };
    const cwd = workspaceOpenPath;
    setEnvironmentError(undefined);
    // Running a command moves on from the thread's failed choice, here and
    // in Details.
    threadEnvSelections.dismiss(thread);
    props.onPendingStatusChange?.(`Starting ${action.name}`);
    showThreadEnvActionStarting(startingKey);
    const startedAt = Date.now();
    let actionStarted = false;
    try {
      await props.desktopApi.runCodexEnvironmentAction({
        backend: thread.source,
        federationTarget: thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: thread.id,
        actionId: action.id,
        ...(cwd ? { cwd } : {}),
      });
      actionStarted = true;
      finishThreadEnvActionStarting(startingKey, Date.now() - startedAt);
      await props.onRefreshNavigation?.();
    } catch (error) {
      if (!actionStarted) {
        clearThreadEnvActionStarting(startingKey);
      }
      if (activeComposerScopeKeyRef.current === submittedScopeKey) {
        setEnvironmentError({
          message: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      props.onPendingStatusChange?.(undefined);
    }
  };

  const setThreadCodexEnvironment = async (
    environmentId?: string,
    actionId?: string,
  ): Promise<void> => {
    if (
      configurationReadOnly ||
      !props.thread ||
      !props.desktopApi?.setCodexThreadEnvironment
    ) {
      return;
    }

    const selecting: EnvironmentSelection = {
      backend: props.thread.source,
      environmentId,
      previousEnvironmentId: props.thread.codexEnvironmentRuntime?.environmentId,
      threadId: props.thread.id,
    };
    setEnvironmentError(undefined);
    threadEnvSelections.choose(selecting);
    props.onPendingStatusChange?.(
      environmentId ? "Selecting environment" : "Clearing environment",
    );
    try {
      await props.desktopApi.setCodexThreadEnvironment({
        backend: props.thread.source,
        federationTarget: props.thread.federation?.ref.target ??
          readRendererFederationTarget(),
        threadId: props.thread.id,
        environmentId,
        actionId,
      });
      // Only this call's own marker: a later selection owns the chip now.
      threadEnvSelections.apply(selecting);
    } catch (error) {
      // Kept with the thread: Details reports it too, and so does this
      // composer when the choice was made there.
      threadEnvSelections.fail(
        selecting,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      props.onPendingStatusChange?.(undefined);
    }
  };

  const pendingAccessOptionRef = useRef<ProviderAccessModeOption | undefined>(undefined);

  const applyExecutionModeSelection = (
    executionMode: ThreadExecutionMode,
  ): void => {
    const pendingOption = pendingAccessOptionRef.current;
    pendingAccessOptionRef.current = undefined;
    const acpOption =
      pendingOption && pendingOption.executionMode === executionMode
        ? pendingOption.acpOption
        : undefined;
    if (props.launchpad) {
      if (pendingOption && pendingOption.executionMode === executionMode) {
        handleLaunchpadPatch(
          launchpadPatchForProviderAccessOption({
            option: pendingOption,
            currentAcpRuntime: props.launchpad.acpRuntime,
          }),
          { keepFocus: true },
        );
      } else if (props.launchpad.executionMode !== executionMode) {
        handleLaunchpadPatch({ executionMode }, { keepFocus: true });
      }
      return;
    }

    if (
      props.thread &&
      !props.updatingExecutionMode &&
      (props.thread.executionMode !== executionMode || acpOption)
    ) {
      setSendError(undefined);
      if (acpOption && acpOption.source !== "model") {
        void props.onSetExecutionMode?.(executionMode, {
          source: acpOption.source,
          optionId: acpOption.optionId,
          value: acpOption.value,
        });
      } else {
        void props.onSetExecutionMode?.(executionMode);
      }
    }
  };

  // The Full Access confirmation lives in the shared gate so every
  // surface that can escalate a thread honors it; `App` owns this
  // window's settings snapshot, so the composer hands the preference and
  // its write down rather than letting the gate read them again.
  const {
    confirmExecutionModeSelection,
    fullAccessRiskDialog,
    requestExecutionModeSelection,
    requiresConfirmation: requiresExecutionModeConfirmation,
  } =
    useExecutionModeSelection({
      applyExecutionMode: applyExecutionModeSelection,
      currentExecutionMode:
        props.launchpad?.executionMode
        ?? props.thread?.executionMode
        ?? "default",
      desktopApi: props.desktopApi,
      dismissed: props.fullAccessRiskWarningDismissed ?? false,
      onDismiss: props.onDismissFullAccessRiskWarning,
    });

  const handleThreadModelSettingsPatch = (
    patch: Partial<
      Pick<
      NavigationThreadSummary,
      "model" | "reasoningEffort" | "serviceTier" | "fastMode" | "cyberAccessProgram"
      >
    >
  ): void => {
    if (!props.thread || !props.onSetThreadModelSettings) {
      return;
    }

    setSendError(undefined);
    void props.onSetThreadModelSettings(patch);
  };
  const resetCyberAccess = () => {
    const patch = { cyberAccessProgram: undefined };
    if (props.launchpad) handleLaunchpadPatch(patch, { keepFocus: true });
    else handleThreadModelSettingsPatch(patch);
  };
  const {
    tokenMiserEnabled,
    tokenMiserDefaultEnabled,
    currentSettings,
    backgroundPrPollingEnabled,
    prAutoDispatchAllowed,
    prAutoDispatchAvailable,
    modelOptions,
    selectedModelOption,
    imagesSupported,
    imagesUnsupportedLabel,
    supportsReasoning,
    selectedReasoningEffort,
    profileModelOption,
    profileReasoningOptions,
    profileReasoningEffort,
    launchpadDiffersFromProfileDefaults,
    supportsFast,
    fastModeOff,
    speedOptions,
    selectedSpeed,
    selectedServiceTier,
    providerAccessControl,
    providerOptions,
    providerPickerEntries,
    launchpadModelScope,
    modelMenuFootnote,
    reviewerBackendOptions,
    reviewerOverridesSupported,
    reviewerAuthorityKey,
    reviewerSelection,
    reviewerModelOptions,
    reviewerReasoningOptions,
    reviewerOverridden,
    reviewOwnerSummary,
    reviewAutoFixSupported,
    reviewAutoFixChecked,
    reviewRunModeDecision,
    reviewSubmissionUnavailable,
    reviewPullRequestWorkspaceNote,
    resolvableReviewerRecents,
    activeReviewerRecentIndex,
    patchReviewer,
    workspaceLabel,
    supportsSteering,
    supportsInterruptSteer,
    launchpadSubmitting,
    subthreadParentTitle,
    scheduledSendOptions,
    sendButtonDisabled,
    cyberBlocksSubmit,
    scheduleButtonDisabled,
    scheduleAffordanceVisible,
    scheduleToggleVisible,
    effectiveScheduledSendAt,
    submitButtonLabel,
    preferSteer,
    steerFirst,
    forkInlineHint,
    forkInlineCompletion,
    commandChip,
    commandInlineHint,
    submitTooltip,
    turnSendActionsVisible,
    turnBackendLabel,
    steerUnavailableReason,
    interruptOffered,
    interruptUnavailableReason,
    pendingSteerReason,
    launchpadWorkspaceOptions,
    launchpadWorkspaceValue,
    launchpadBranchPickerOptions,
    launchpadCodexEnvironmentOptions,
    selectedCodexEnvironment,
    threadEnvironment,
    threadCodexEnvironmentActions,
    threadCodexEnvironmentPickerOptions,
    selectedThreadCodexAction,
    threadEnvironmentBusy,
    threadEnvironmentValue,
    threadWorkspace,
    showPrAutoDispatchToggle,
    threadAutoFix,
    environmentMenuAction,
    workspaceOpenPath,
    editorApplication,
    terminalApplication,
    sourceBranch,
    keepLocalBranchAvailable,
    keepLocalBranchSelected,
    localCheckoutBranch,
    leaveLocalBranchOptions,
    branchOptions,
    freshBaseOptions,
    freshBaseRef,
    canMoveThreadProject,
    canHandoffThreadWorkspace,
    toNewWorktree,
    fromWorktreeToNew,
    openHandoffDialog,
    handoffDialogRef,
    submitHandoff,
    openWorkspaceApplication,
    handoffDisabled,
    handoffWorktreeLock,
    leaveSourceBranchOptions,
    dismissAutocomplete,
    handleAutocompleteKeyDown,
    composerDisabled,
    launchpadMachine,
    composerPlaceholder,
    handleComposerChange,
    handleComposerClick,
    handleTiptapComposerKeyDown,
    visibleFileAttachments,
    hasVisibleAttachments,
    remoteUploadTargetLabel,
    uploadingRemoteFileCount,
    failedRemoteFileUploads,
    stripLightboxItems,
    expandedStripIndex,
    expandedStripItem,
    previousStripItem,
    nextStripItem,
    environmentSetup,
    environmentSetupRetryId,
    composerErrorEntries,
  } = useComposerPresentation();
  const accessHold = useComposerAccessReset();

  function useComposerAccessReset() {
    return useAccessReset(
      props.launchpad?.directoryKey ?? (props.thread ? threadSummaryIdentityKey(props.thread) : ""),
      selectedModelOption,
      (backend?.kind ?? props.thread?.source ?? props.launchpad?.backend) === "codex" && !isRetiredDaybreakAlias(currentSettings?.model)
        ? currentSettings?.cyberAccessProgram : undefined,
      props.launchpad || props.onSetThreadModelSettings ? resetCyberAccess : undefined,
    );
  }

  // Choosing an environment keeps the command chosen for it before, as
  // Details › Thread › Environment does.
  const selectThreadEnvironment = (value: string): Promise<void> => {
    const environment = threadEnvironment.options.find((candidate) => candidate.id === value);
    return setThreadCodexEnvironment(
      value || undefined,
      resolveEnvironmentActionId(
        environment,
        undefined,
        props.thread?.codexEnvironmentRuntime?.selectedActionIdByEnvironmentId,
      ),
    );
  };

  const { reviewStartDisabled, reviewStartLabel, reviewStartButtonRef } = useComposerReviewStart();

  function useComposerReviewStart() {
    const reviewStartDisabled = reviewStepBlocked || !buildConfiguredReviewCommand(reviewConfig)
      || (reviewWorkspaceSelectionRequired && !reviewConfig?.workspaceCwd)
      || reviewSubmissionUnavailable;
    const reviewStartLabel = reviewPullRequestsTogether
      ? "Start combined review"
      : reviewPullRequestBatch
        ? `Start ${selectedReviewPullRequests.length} reviews`
        : "Start review";
    const reviewStartButtonRef = useReviewCardStart({
      todoId: reviewSetupTodoId,
      label: reviewStartLabel,
      unavailable: reviewStartDisabled || Boolean(futureScheduledDraftSendAt),
      start: () => {
        void submitConfiguredReviewComposer();
      },
      onReviewSetupChange: props.onReviewSetupChange,
    });
    return { reviewStartDisabled, reviewStartLabel, reviewStartButtonRef };
  }

  function useComposerPresentation() {
    // Remote controls use the owner's feature gate/default, never the viewer's.
    // Older owners omit this metadata, so the override control stays hidden.
    const miserBackend = props.launchpad?.backend ?? props.thread?.source;
    const tokenMiserEnabled = filesystemFederationTarget?.scope === "remote"
      ? backend?.tokenMiser?.enabled
      : (miserBackend === "codex" && props.tokenMiserEnabled)
        || (props.tokenMiserCaptureEnabled && ["codex", "claude", "acp:antigravity", "acp:opencode"].includes(miserBackend ?? ""));
    const tokenMiserDefaultEnabled = filesystemFederationTarget?.scope === "remote"
      ? backend?.tokenMiser?.defaultEnabled
      : props.tokenMiserDefaultEnabled;
    const currentSettings = props.launchpad ?? props.thread;
    const backgroundPrPollingEnabled =
      props.backgroundPrPollingEnabled ?? true;
    const prAutoDispatchAllowed = props.prAutoDispatchAllowed ?? true;
    const prAutoDispatchAvailable =
      backgroundPrPollingEnabled && prAutoDispatchAllowed;
    const activeProviderKey = props.launchpad
      ? navigationLaunchpadProviderKey(props.launchpad)
      : backend?.kind;
    const modelOptions = (backend?.kind === "codex" || backend?.kind === "acp:opencode") && props.launchpad
      ? (
          buildProviderPickerEntries([backend]).find((entry) => entry.value === activeProviderKey)?.models
          ?? (backend.kind === "acp:opencode" && activeProviderKey === "acp:opencode"
            ? backend.launchpadOptions?.models ?? []
            : [])
        )
      : backend?.launchpadOptions?.models ?? [];
    const modelBackend = backend ? {
      ...backend, launchpadOptions: { ...backend.launchpadOptions, models: modelOptions },
    } : undefined;
    // Codex model providers list their models after Codex's own, one titled
    // section each. Codex fixes a thread's provider when it starts, so an
    // existing thread offers only its own provider's models.
    const threadModelProvider = backend?.kind === "codex" && props.thread && !props.launchpad
      ? codexProviderIdOfModel(props.thread.model)
      : undefined;
    const threadProviderLabel = threadModelProvider
      ? modelOptions.find((model) => model.providerId === threadModelProvider)?.providerLabel
        ?? threadModelProvider
      : "Codex";
    const threadModelMenuFootnote = backend?.kind === "codex"
      && props.thread
      && !props.launchpad
      && (threadModelProvider || modelOptions.some((model) => model.providerId))
      ? `This thread runs on ${threadProviderLabel}. To use another provider, hand it off to a new thread.`
      : undefined;
    const selectedModelOption: BackendModelOption | undefined =
      findModelOption(modelOptions, currentSettings?.model) ??
      (currentSettings?.model
        ? { id: currentSettings.model, label: currentSettings.model }
        : getDefaultModelOption(modelBackend));
    // Image attachments are allowed unless the active model explicitly reports
    // no image support (Codex Spark) or the ACP agent advertises
    // `prompt.image: false`. `undefined` on either signal means "assume
    // supported" so existing backends keep working.
    const imagesSupported =
      selectedModelOption?.supportsImage !== false &&
      backend?.acp?.runtime?.agentCapabilities?.prompt?.image !== false;
    const imagesUnsupportedLabel =
      selectedModelOption?.label ?? currentSettings?.model ?? "This mode";
    const supportsReasoning =
      selectedModelOption?.supportsReasoning ??
      Boolean(backend?.launchpadOptions?.reasoningEfforts?.length);
    const selectedReasoningEffort = supportsReasoning
      ? getReasoningEffortValue(
          backend,
          selectedModelOption,
          currentSettings?.reasoningEffort,
        )
      : undefined;
    const profileModelDefaults = backend
      ? filesystemFederationTarget?.scope === "remote"
        ? backend.modelProviderDefaults?.[activeProviderKey ?? backend.kind]
          ?? (activeProviderKey === backend.kind ? backend.modelDefaults : undefined)
        : props.providerModelDefaults?.[activeProviderKey ?? backend.kind]
      : undefined;
    const profileModelOption =
      findModelOption(modelOptions, profileModelDefaults?.model)
      ?? getDefaultModelOption(modelBackend);
    const profileReasoningOptions = getReasoningEffortsForModel(
      backend,
      profileModelOption,
    );
    const configuredProfileReasoning = profileModelOption
      ? profileModelDefaults?.reasoningEffortsByModel[profileModelOption.id]
      : undefined;
    const profileReasoningEffort =
      configuredProfileReasoning
      && profileReasoningOptions.includes(configuredProfileReasoning)
        ? configuredProfileReasoning
        : getDefaultReasoningEffort(backend, profileModelOption);
    const launchpadDiffersFromProfileDefaults =
      Boolean(props.launchpad && profileModelOption)
      && (
        props.launchpad?.model !== profileModelOption?.id
        || (
          profileReasoningOptions.length > 0
          && props.launchpad?.reasoningEffort !== profileReasoningEffort
        )
      );
    const fastAllowed = filesystemFederationTarget?.scope === "remote"
      ? backend?.codexFastAllowed !== false
      : props.codexFastAllowed !== false;
    const fastTiers = backend?.kind === "codex"
      ? codexSpeedOptions(selectedModelOption, true, backend.launchpadOptions?.supportsFastMode)
      : [];
    const fastModeOff = !fastAllowed && fastTiers.length > 1;
    const speedOptions = fastModeOff ? FAST_MODE_OFF.options : fastTiers;
    const supportsFast = speedOptions.includes("fast");
    const selectedSpeed = selectedCodexSpeed(currentSettings ?? {});
    const selectedServiceTier =
      currentSettings?.serviceTier ?? backend?.launchpadOptions?.serviceTiers?.[0];
    const providerAccessControl = getProviderAccessControl(backend, currentSettings, {
      includeUnavailableAuto: true,
    });
    const providerOptions = useMemo(
      () => props.backends?.filter(
        (candidate) => candidate.available && candidate.capabilities.createThread
      ) ?? [],
      [props.backends],
    );
    // Each Codex model provider is its own entry, named the way the owner
    // named it. It still starts a `codex` thread; its models carry the
    // provider in their qualified ids.
    const providerPickerEntries = useMemo(
      () => buildProviderPickerEntries(providerOptions),
      [providerOptions],
    );
    // A new chat's Model menu offers the chosen provider's models only.
    const launchpadModelScope = props.launchpad
      && (backend?.kind === "codex" || backend?.kind === "acp:opencode")
      ? { model: selectedModelOption?.id ?? props.launchpad.model }
      : undefined;
    const scopedCodexProviderId = backend?.kind === "codex"
      ? codexProviderIdOfModel(launchpadModelScope?.model ?? (props.launchpad ? undefined : props.thread?.model))
      : undefined;
    const scopedOpenCodeProviderId = backend?.kind === "acp:opencode"
      ? openCodeProviderIdOfModel(launchpadModelScope?.model ?? (props.launchpad ? undefined : props.thread?.model))
      : undefined;
    const modelMenuFootnote = [
      threadModelMenuFootnote,
      scopedCodexProviderId
        ? modelProviderCatalogNote(
            backend?.codexModelProviders?.find((state) => state.id === scopedCodexProviderId),
          )
        : scopedOpenCodeProviderId
          ? modelProviderCatalogNote(
              backend?.openCodeModelProviders?.find((state) => state.id === scopedOpenCodeProviderId),
            )
          : undefined,
    ].filter(Boolean).join(" ") || undefined;
    // Backends we can hand a review to. `reviewRunner` doubles as the feature
    // probe for reviewer overrides: an instance that predates them never sets
    // it, so a viewer federated to an older owner finds no eligible reviewers
    // and keeps the row read-only rather than sending a `reviewBackend` that
    // owner would silently ignore.
    const reviewerBackendOptions =
      props.backends?.filter(
        (candidate) =>
          candidate.available && candidate.capabilities.reviewRunner === true
      ) ?? [];
    // Gated on an existing thread: the launchpad's materialize path takes only
    // a review target (`onMaterializeLaunchpad`), so a reviewer picked there
    // would be accepted by the UI and then silently dropped on submit.
    const reviewerOverridesSupported =
      Boolean(props.thread) && reviewerBackendOptions.length > 0;
    const reviewerFederationTarget =
      props.thread?.federation?.ref.target ?? rendererFederationTarget;
    const reviewerAuthorityKey =
      reviewerFederationTarget?.scope === "remote"
        ? `remote:${reviewerFederationTarget.instanceId}`
        : "local";
    reviewerAuthorityKeyRef.current = reviewerAuthorityKey;
    const reviewerRecents =
      reviewerRecentsState.authorityKey === reviewerAuthorityKey
        ? reviewerRecentsState.recents
        : [];
    const reviewerSelection = resolveReviewerSelection({
      backends: props.backends,
      override: reviewConfig?.reviewer,
      reviewerBackends: reviewerOverridesSupported ? reviewerBackendOptions : [],
      threadBackend: props.thread?.source,
      threadCyberProgram: currentSettings?.cyberAccessProgram,
      threadModel: selectedModelOption?.id,
      threadReasoningEffort: supportsReasoning ? selectedReasoningEffort : undefined,
    });
    const reviewerModelOptions =
      reviewerSelection.summary?.launchpadOptions?.models ?? [];
    const reviewerReasoningOptions = getReasoningEffortsForModel(
      reviewerSelection.summary,
      reviewerSelection.model,
    );
    const reviewerOverridden = Boolean(reviewConfig?.reviewer);
    const reviewOwnerSummary = reviewThreadOwnerSummary;
    const reviewAutoFixSupported =
      reviewOwnerSummary?.capabilities.reviewAutoFix === true;
    const reviewAutoFixChecked = !reviewWaitsAfter(reviewConfig);
    const reviewRunModeDecision = props.thread
      ? resolveReviewRunMode({
          ownerSummary: reviewOwnerSummary,
          pullRequestSet: reviewPullRequestsTogether
            && reviewPullRequestsTogetherRuns(reviewerSelection.summary?.capabilities.reviewRunner === true),
          requestedRunMode: reviewConfig?.runModeChosen ? reviewConfig.runMode : undefined,
          reviewerChosen: Boolean(reviewConfig?.reviewer),
          reviewerBackend: reviewerSelection.backend,
          reviewerSummary: reviewerSelection.summary,
          cyberAccessProgram: reviewerSelection.cyberAccessProgram,
          thread: props.thread,
          workspaceCwd: reviewConfig?.workspaceCwd,
        })
      : {
          controlDisabled: false,
          explicitRunModeSupported: false,
          runMode: "codex-sub-agent" as const,
          subagentDisabled: true,
          nativeDisabled: true,
          submissionUnavailable: false,
        };
    const reviewSubmissionUnavailable =
      reviewRunModeDecision.submissionUnavailable;
    // A PR from another attached repository moves the review to that project
    // and forces its run mode, and both controls sit away from the picker. Say
    // so beside the choice, in the resolver's words, so this line and the mode
    // chip's tooltip cannot disagree.
    const reviewPullRequestWorkspaceNote =
      reviewConfig?.target === "pullRequest"
      && selectedReviewPullRequests.length > 0
      && reviewWorkspaceSelectionRequired
      && reviewConfig.workspaceCwd
      && props.thread
      && !reviewWorkspacePathMatches(
        reviewConfig.workspaceCwd,
        findPrimaryReviewWorkspaceCwd(props.thread),
      )
        ? [
            `Reviews in ${reviewWorkspaceOptions.find((option) =>
              option.cwd === reviewConfig.workspaceCwd
            )?.label ?? reviewConfig.workspaceCwd}.`,
            reviewRunModeDecision.helpText,
          ].filter(Boolean).join(" ")
        : undefined;
    // A remembered combination is only offered while it still resolves against
    // the owner's current catalog. Recents are disposable, so a dead row is
    // noise rather than a preference worth preserving.
    const resolvableReviewerRecents = (() => {
      const seen = new Set<string>();
      const rows: ModelSettingsRecent[] = [];
      for (const recent of reviewerRecents) {
        const summary = reviewerBackendOptions.find(
          (candidate) => candidate.kind === recent.backend,
        );
        if (!summary) {
          continue;
        }
        const resolvedModel = recent.model
          ? findOfferedModelOption(summary.launchpadOptions?.models ?? [], recent.model)
          : undefined;
        if (recent.model && !resolvedModel) {
          continue;
        }
        const key = JSON.stringify([
          recent.backend,
          resolvedModel?.id ?? recent.model ?? "",
          recent.reasoningEffort ?? "",
        ]);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        rows.push(recent);
      }
      return rows;
    })();
    // Match by resolved model id so a bare Claude id and its Default-window
    // variant stay highlighted after deduplication.
    const activeReviewer = reviewConfig?.reviewer;
    const activeReviewerBackend = activeReviewer
      ? reviewerBackendOptions.find((candidate) => candidate.kind === activeReviewer.backend)
      : undefined;
    const activeReviewerModels = activeReviewerBackend?.launchpadOptions?.models ?? [];
    const activeReviewerModelId = activeReviewer?.model
      ? (findOfferedModelOption(activeReviewerModels, activeReviewer.model)?.id ?? activeReviewer.model)
      : "";
    const activeReviewerRecentIndex = activeReviewer
      ? resolvableReviewerRecents.findIndex((recent) => {
          if (recent.backend !== activeReviewer.backend) return false;
          const recentModelId = recent.model
            ? (findOfferedModelOption(activeReviewerModels, recent.model)?.id ?? recent.model)
            : "";
          return recentModelId === activeReviewerModelId
            && (recent.reasoningEffort ?? "") === (activeReviewer.reasoningEffort ?? "");
        })
      : -1;

    const patchReviewer = (
      build: (current: ReviewerSettings | undefined) => ReviewerSettings | undefined,
    ): void => {
      setReviewConfig((current) => {
        const base =
          current
          ?? createReviewConfig({
            directory: props.directory,
            thread: props.thread,
          });
        return { ...base, reviewer: build(base.reviewer) };
      });
      setSendError(undefined);
    };
    const workspaceLabel = formatThreadWorkspaceLabel(props.thread);
    const supportsSteering =
      Boolean(backend?.capabilities.steerTurn) &&
      selectedModelOption?.supportsSteering !== false;
    // The backend summaries describe the instance this window fronts. A
    // peer's thread pinned into a local window is answered by an owner whose
    // capabilities this window cannot see, and an owner that predates
    // Interrupt would quietly deliver it as a Steer.
    const threadOwnerTarget = props.thread?.federation?.ref.target;
    const backendsDescribeThreadOwner =
      threadOwnerTarget?.scope !== "remote"
      || rendererFederationTarget?.instanceId === threadOwnerTarget.instanceId;
    const supportsInterruptSteer =
      supportsSteering
      && backendsDescribeThreadOwner
      && backend?.capabilities.interruptSteerTurn === true;
    const launchpadSubmitting = isLaunchpad && (sending || Boolean(props.launchpadMaterializing));
    // A launchpad with a parent starts a sub-thread. Detaching clears the
    // parent, and the copy goes back to a plain new thread.
    const subthreadParentTitle = isLaunchpad && props.launchpad?.parentThreadId
      ? props.launchpad.parentThreadTitle || props.launchpad.parentThreadId
      : undefined;
    // A Discard asked from outside, run as the Cancel button runs it. Each
    // request runs once, and only against the launchpad it names.
    const handledLaunchpadCancelRequestIdRef = useRef<number | undefined>(undefined);
    useEffect(() => {
      const request = props.launchpadCancelRequest;
      if (!request || handledLaunchpadCancelRequestIdRef.current === request.id) {
        return;
      }
      handledLaunchpadCancelRequestIdRef.current = request.id;
      if (
        !props.launchpad
        || props.launchpad.directoryKey !== request.directoryKey
        || launchpadSubmitting
      ) {
        return;
      }
      abandonComposerDraftSnapshot(composerScopeKey);
      props.onCancelLaunchpad?.(request.directoryKey);
    }, [props.launchpadCancelRequest]);
    const backendsDescribeScheduleOwner =
      filesystemFederationTarget?.scope !== "remote"
      || rendererFederationTarget?.instanceId === filesystemFederationTarget.instanceId;
    const shortTermResetAt = backendsDescribeScheduleOwner
      ? getShortTermRateLimitResetAt({
          rateLimits: backend?.rateLimits,
          now: scheduleNow,
          selectedModelOption,
        })
      : undefined;
    const scheduledSendOptions: ScheduledSendMenuOption[] = [
      ...(shortTermResetAt
        ? [
            {
              label: "Send after rate limit reset",
              description: `In ${formatScheduledSendCountdown(
                shortTermResetAt + RATE_LIMIT_RESET_BUFFER_MS,
                scheduleNow,
              )}–${formatScheduledSendCountdown(
                shortTermResetAt + RATE_LIMIT_RESET_BUFFER_MS + RATE_LIMIT_RESET_JITTER_MS,
                scheduleNow,
              )} · 5–10m buffer`,
              rateLimitResetAt: shortTermResetAt,
            },
          ]
        : []),
      ...SCHEDULED_SEND_OPTIONS.map((option) => ({
        delayMs: option.delayMs,
        label: option.label,
      })),
    ];
    const cyberBlocked = (backend?.kind ?? props.thread?.source ?? props.launchpad?.backend) === "codex" && (
      isRetiredDaybreakAlias(currentSettings?.model)
      || (currentSettings?.cyberAccessProgram !== undefined
        && cyberProgramStanding(currentSettings.cyberAccessProgram, selectedModelOption) === "denied")
    );
    // Only recognized commands that dispatch no chat turn can bypass admission.
    // Unknown slash-prefixed text still goes to the model.
    const commandWithoutTurn = goalCommand || lockCommandNote !== undefined || artifactCommand !== undefined || mcpInventoryDetail
      || forkCommand || draftOpensCodeReviewPanel || (parsedReviewCommand && isBareReviewCommand);
    const cyberBlocksSubmit = cyberBlocked && !commandWithoutTurn;
    const sendBlocked =
      cyberBlocksSubmit ||
      forking ||
      preparingSend ||
      preparingImages ||
      props.disabled ||
      remoteFileUploads.uploads.length > 0 ||
      steering ||
      (!activeTurnId && sending && !isLaunchpad);
    const nothingToSend =
      !hasComposerContent &&
      imageAttachments.length === 0 &&
      fileAttachments.length === 0;
    // Send finishes live dictation first, so spoken words count as content
    // before they reach the draft.
    const sendButtonDisabled =
      sendBlocked ||
      Boolean(goalCommand && goalControls.busy) ||
      (nothingToSend && dictation.phase !== "listening" && dictation.phase !== "finishing");
    // A scheduled send would leave without the transcript.
    const scheduleButtonDisabled =
      cyberBlocked || sendBlocked ||
      nothingToSend ||
      dictation.phase !== "idle" ||
      launchpadSubmitting ||
      (!props.thread && !props.launchpad) ||
      Boolean(props.launchpad && !props.onMaterializeLaunchpad) ||
      isCompactCommand || Boolean(forkCommand) ||
      lockCommandNote !== undefined || artifactCommand !== undefined || Boolean(goalCommand);
    // Only surface the schedule caret where scheduling actually applies. In the
    // compact command or a thread-less composer there is nothing to schedule,
    // so the split collapses to a plain Send pill instead of parking a
    // permanently-dimmed half-button next to it. A launchpad is schedulable:
    // choosing a time materializes its workspace/thread immediately and defers
    // only the first action.
    const scheduleAffordanceVisible =
      Boolean(
        props.thread
        || (props.launchpad && props.onMaterializeLaunchpad)
      ) && !isCompactCommand && !forkCommand && !goalCommand && lockCommandNote === undefined && artifactCommand === undefined;
    // A pending draft schedule (e.g. after editing a scheduled item) surfaces as
    // a checkable toggle between the caret and Send rather than hijacking the
    // Send label into a countdown. Armed → Send keeps the schedule; unarmed →
    // Send fires now. The toggle only shows where scheduling applies — and never
    // while the review-config panel is open, since that panel owns its own
    // scheduled-send button and doesn't read `scheduleArmed`; showing the toggle
    // there would let an operator "uncheck" a schedule the review submit ignores.
    const scheduleToggleVisible =
      scheduleAffordanceVisible
      && Boolean(futureScheduledDraftSendAt)
      && !isReviewComposerOpen;
    const effectiveScheduledSendAt = scheduleArmed
      ? futureScheduledDraftSendAt
      : undefined;
    const turnSubmitButtonLabel = preparingSend
      ? "Preparing…"
      : launchpadSubmitting ||
        activeTurnId ||
        queuedTurns.some((queued) =>
          Boolean(queued.backendQueuePending || queued.queueEntryId)
        ) ||
        props.threadBusy
          ? "Queue"
          : sending
            ? props.launchpad
              ? "Starting…"
              : "Sending…"
            : props.launchpad
              ? subthreadParentTitle ? "Start sub-thread" : "Start thread"
              : "Send";
    const submitButtonLabel = forking
      ? "Forking…"
      : forkCommand
        ? "Fork"
        : goalCommand ? goalControls.label(goalCommand) : turnSubmitButtonLabel;
    // The command menu owns the "/fork" row until it closes; after that the
    // input draws the parameters still available as muted text after the caret.
    const forkInlineHint =
      (supportsForkCommand || supportsSubthreadCommand)
      && autocompleteKind !== "slash"
      && !forking
        ? forkCommandHint(draft)
        : undefined;
    const forkInlineCompletion = forkInlineHint
      ? forkCommandCompletion(draft)
      : undefined;
    // Claude and ACP agents read a command from the start of the prompt, so a
    // draft that starts with one of their commands draws it as a chip and, until
    // an argument is typed, the arguments it takes.
    const commandBackend = props.launchpad?.backend ?? props.thread?.source;
    const { chip: commandChip, hint: providerCommandInlineHint } = describeLeadingCommand({
      commands: props.providerCommands?.filter((command) =>
        backendDrawsCommandChips(command.backend ?? commandBackend)
      ) ?? [],
      draft,
      showHint:
        autocompleteKind !== "slash"
        && !forkInlineHint
        && !forking
        && !preparingSend,
      skillTokens,
    });
    const commandInlineHint = goalCommand?.action === "read"
      && autocompleteKind !== "slash" && goalControls.state?.supported
      ? GOAL_ARGUMENT_HINT
      : providerCommandInlineHint;
    // Mid-turn the send menu also names how this message can meet the running
    // turn. Steer stays listed where the provider or model cannot do it,
    // dimmed with the reason, so the menu explains the gap. Interrupt is
    // listed only for a provider that can cut in at all; where it can but
    // not right now, it is dimmed with the reason instead. A peer's thread
    // keeps it: this window cannot see that owner's capabilities, so it
    // points to the owner's window rather than ruling Interrupt out.
    const turnSendActionsVisible =
      submitButtonLabel === "Queue"
      && Boolean(activeTurnId)
      && Boolean(props.thread)
      && !isLaunchpad
      && !parsedReviewCommand;
    const turnBackendLabel = props.thread
      ? formatBackendLabel(props.thread.source, props.backends)
      : "This agent";
    // A steer names its turn. Until the provider has named this one, the owner
    // would hold the message as if the turn had ended.
    const turnNotIdentified = Boolean(
      props.thread && activeTurnId && isPendingTurnId(props.thread.id, activeTurnId),
    );
    const steerUnavailableReason = supportsSteering
      ? turnNotIdentified ? TURN_NOT_IDENTIFIED : undefined
      : backend?.capabilities.steerTurn
        ? `${selectedModelOption?.label ?? selectedModelOption?.id ?? "This model"} can't take messages mid-turn`
        : `${turnBackendLabel} can't take messages mid-turn`;
    const interruptOffered = !backendsDescribeThreadOwner
      || backend?.capabilities.interruptSteerTurn === true;
    // Interrupt rides the steer path, so whatever blocks Steer blocks it too.
    const interruptUnavailableReason = steerUnavailableReason
      ?? (backendsDescribeThreadOwner
        ? undefined
        : "Open this instance's window to interrupt");
    // One steer at a time: a second would be dropped while the first waits.
    const pendingSteerReason = pendingSteer
      ? "Another message is already steering in"
      : undefined;
    const preferSteer = usePreferSteer();
    const canSteerNow = turnSendActionsVisible && !steerUnavailableReason && !pendingSteer;
    // Plan needs a turn of its own, so a draft with Plan on queues. Steer is
    // still in the menu, where choosing it gives Plan up knowingly.
    const planNeedsOwnTurn = planModeEnabled && supportsPlanMode;
    // An agent runs a command only from the start of a prompt. Mid-turn it
    // would read as text, or cut the running work off.
    const commandNeedsOwnTurn = Boolean(commandChip);
    const steerFirst =
      preferSteer === true && canSteerNow && !effectiveScheduledSendAt
      && !planNeedsOwnTurn && !commandNeedsOwnTurn;
    const submitTooltip = useSendDeliveryTooltip(
      describeSendDelivery({
        canSteer: canSteerNow,
        preferSteer,
        steerFirst,
        steerBlockedReason: turnSendActionsVisible
          ? steerUnavailableReason
            ?? pendingSteerReason
            ?? (planNeedsOwnTurn ? "Plan mode starts its own turn" : undefined)
            ?? (commandNeedsOwnTurn ? COMMAND_NEEDS_OWN_TURN : undefined)
          : undefined,
      }),
      submitButtonLabel,
    );
    const launchpadWorkspaceOptions = props.launchpad
      ? buildLaunchpadWorkspaceOptions(props.launchpad, props.directory)
      : [];
    const launchpadWorkspaceValue =
      props.launchpad &&
      launchpadWorkspaceOptions.some((option) => option.value === props.launchpad?.workMode)
        ? props.launchpad.workMode
        : "local";
    // Pure function of the launchpad draft + directory git status; memoize so
    // typing in the prompt (which re-renders the composer) doesn't rebuild the
    // branch option list every keystroke.
    const launchpadBranchPickerOptions = useMemo(
      () =>
        props.launchpad
          ? buildLaunchpadBranchPickerOptions(props.launchpad.branchName, props.directory)
          : [],
      [props.launchpad, props.directory],
    );
    const launchpadCodexEnvironmentOptions =
      props.launchpad?.codexEnvironmentOptions ?? [];
    const selectedCodexEnvironment = launchpadCodexEnvironmentOptions.find(
      (environment) => environment.id === props.launchpad?.codexEnvironmentId,
    );
    // The picker lists the environments discovered in the thread's workspace,
    // plus the one its runtime has selected when that one is not among them:
    // a deleted worktree, or a checkout without `.codex/environments/`,
    // reports no options while the runtime keeps its environment and
    // commands. Details › Thread › Environment reads this same model.
    const threadEnvironment = deriveThreadEnvironmentModel({
      codexEnvironmentOptions:
        props.thread?.codexEnvironmentOptions ?? preview?.codexEnvironmentOptions,
      codexEnvironmentRuntime: controlRuntime,
    });
    const threadCodexEnvironmentPickerOptions = threadEnvironment.options;
    const threadCodexEnvironmentActions = threadEnvironment.actions;
    const selectedThreadCodexAction = threadEnvironment.selectedAction;
    // The Environment chip is busy while a selection is in flight here, and
    // while any setup run streams for this thread. Main records the runtime
    // only after setup exits, so without this the chip keeps reading the old
    // value (often "No environment") and stays clickable beside a running
    // setup row. The stream also covers a run this composer did not start,
    // such as setup still finishing for a thread whose launch just created it.
    const threadEnvironmentChoice = props.thread
      ? deriveEnvironmentChoice({
          thread: props.thread,
          selection: threadEnvSelecting,
          runtimeEnvironmentId: props.thread.codexEnvironmentRuntime?.environmentId,
          currentEnvironmentId: controlRuntime?.environmentId,
          runningSetup:
            props.environmentSetup?.phase === "setup"
            && props.environmentSetup.status === "running"
              ? props.environmentSetup
              : undefined,
        })
      : undefined;
    const threadEnvironmentBusy = threadEnvironmentChoice?.busy ?? false;
    const threadEnvironmentValue = threadEnvironmentChoice?.environmentId ?? "";
    const threadWorkspace = props.thread ? getThreadWorkspace(props.thread) : undefined;
    const showPrAutoDispatchToggle = Boolean(
      props.thread && (getPrimaryWorkspaceRepository(props.thread) || preview?.primaryGitRepository),
    );
    // The same Auto-fix control as the PR row in Details › Thread.
    const threadAutoFix = props.thread && showPrAutoDispatchToggle
      ? deriveThreadAutoFix(props.thread, {
          backgroundPrPollingEnabled,
          prAutoDispatchAllowed,
          watchMergeBuildsDefault: props.watchMergeBuildsDefault,
          directories: props.directories,
          onSetThreadPrAutoDispatch: props.onSetThreadPrAutoDispatch,
        })
      : undefined;
    // Environments are edited on the machine that runs them, so a peer's
    // thread or a remote execution workspace gets no editor here.
    const environmentEditPath =
      !props.onEditEnvironments
      || filesystemFederationTarget?.scope === "remote"
      || props.thread?.codexEnvironmentRuntime?.executionTarget === "remote"
        ? undefined
        : props.launchpad
          ? props.launchpad.directoryPath
          : props.thread?.codexEnvironmentRuntime?.cwd ?? threadWorkspace?.sourcePath;
    const onEditEnvironments = props.onEditEnvironments;
    const environmentMenuAction = environmentEditPath && onEditEnvironments
      ? {
          label: "Edit environments…",
          icon: PencilIcon,
          onSelect: () => onEditEnvironments(environmentEditPath),
        }
      : undefined;
    const workspaceOpenPath = props.workspaceActionsBlocked ? undefined : getComposerWorkspaceOpenPath({
      directory: props.directory,
      launchpad: props.launchpad,
      threadWorkspace,
    });
    const editorApplication = props.applications?.editors.find(
      (application) =>
        application.canOpenWorkspace &&
        application.id === props.applications?.preferredEditorId.value,
    ) ?? props.applications?.editors.find(
      (application) => application.canOpenWorkspace,
    );
    const terminalApplication = props.applications?.terminals.find(
      (application) =>
        application.canOpenWorkspace &&
        application.id === props.applications?.preferredTerminalId.value,
    ) ?? props.applications?.terminals.find(
      (application) => application.canOpenWorkspace,
    );
    const sourceBranch =
      threadWorkspace?.mode === "worktree"
        ? props.thread?.observedGitBranch ??
          props.thread?.gitBranch ??
          props.directory?.gitStatus?.currentBranch
        : props.directory?.gitStatus?.currentBranch ??
          props.thread?.observedGitBranch ??
          props.thread?.gitBranch;
    const keepLocalBranchAvailable = Boolean(props.onMoveThreadToMainCheckout)
      && threadWorkspace?.mode === "worktree";
    const keepLocalBranchSelected = handoffDialog === "worktree-to-local"
      && keepLocalBranchAvailable
      && worktreeHandoffStrategy === "keep-local-branch";
    // The project's own status describes the main checkout, not the worktree.
    const localCheckoutBranch = threadWorkspace?.mode === "worktree"
      ? props.directory?.gitStatus?.currentBranch
      : undefined;
    const leaveLocalBranchOptions = useMemo(
      () =>
        buildLeaveLocalBranchPickerOptions({
          currentBranch: sourceBranch,
          directory: props.directory,
        }),
      [sourceBranch, props.directory],
    );
    const branchOptions = leaveLocalBranchOptions.map((option) => option.name);
    const freshBaseOptions = useMemo(
      () => buildLaunchpadBranchPickerOptions(undefined, props.directory),
      [props.directory],
    );
    const defaultFreshBaseRef = useMemo(
      () => pickFreshHandoffBaseRef(freshBaseOptions, props.directory),
      [freshBaseOptions, props.directory],
    );
    const freshBaseRef = pickedFreshBaseRef || defaultFreshBaseRef;
    const canMoveThreadProject = Boolean(
      props.thread &&
        !props.workspaceActionsBlocked &&
        threadWorkspace &&
        props.onHandoffThreadWorkspace &&
        props.thread.workspaceHandoff?.available !== false &&
        !sending &&
        !activeTurnId &&
        !queuedTurns.some((queued) => queued.backendQueuePending
          || (queued.queueEntryId && !queued.manualReleaseRequired && !queued.paused)) &&
        !props.pendingRequestActive &&
        !props.pendingUserInputActive &&
        !handoffSubmitting
    );

    const canHandoffThreadWorkspace = canMoveThreadProject
      && isThreadWorkspaceHandoffEligible({ sourceBranch, threadWorkspace });

    useEffect(() => {
      if (activeTurnId) {
        setWorkspaceMenuOpen(false);
      }
    }, [activeTurnId]);

    // Both directions create a new worktree and offer the same strategies.
    const toNewWorktree = handoffDialog === "local-to-worktree"
      || handoffDialog === "worktree-to-worktree";
    const fromWorktreeToNew = handoffDialog === "worktree-to-worktree";
    // Only these archive the worktree being left; a fresh start keeps it, and
    // the owner never archives a worktree created outside PwrAgent.
    const sourceWorktreeIsExternal = Boolean(threadWorkspace && props.thread?.linkedDirectories?.some((directory) =>
      directory.kind === "worktree"
      && directory.worktreeOwnership === "external"
      && (directory.worktreePath ?? directory.path) === threadWorkspace.sourcePath));
    const handoffArchivesSource = Boolean(threadWorkspace?.mode === "worktree"
      && !sourceWorktreeIsExternal
      && (handoffDialog === "worktree-to-local"
        || (fromWorktreeToNew && localHandoffStrategy !== "fresh-from-base")));
    // Every handoff out of a worktree reads it, so one created outside
    // PwrAgent still offers the branches it was on; only archiving shows a lock.
    const handoffLeavesWorktree = threadWorkspace?.mode === "worktree"
      && (handoffDialog === "worktree-to-local" || fromWorktreeToNew);
    const handoffWorktreeLock = useHandoffWorktreeLock({
      desktopApi: props.desktopApi,
      thread: props.thread,
      worktreePath: handoffLeavesWorktree ? threadWorkspace?.sourcePath : undefined,
      archives: handoffArchivesSource,
    });
    // Only while its picker shows: every directory refresh would otherwise
    // walk the whole branch list in every mounted composer.
    const showsLeaveSourcePicker = fromWorktreeToNew && localHandoffStrategy === "move-branch";
    const leaveSourceBranchOptions = useMemo(
      () =>
        showsLeaveSourcePicker
          ? buildLeaveSourceWorktreeBranchPickerOptions({
            currentBranch: sourceBranch,
            directory: props.directory,
            recentBranches: handoffWorktreeLock.recentBranches,
          })
          : [],
      [showsLeaveSourcePicker, sourceBranch, props.directory, handoffWorktreeLock.recentBranches],
    );
    const openHandoffDialog = (
      direction: HandoffThreadWorkspaceRequest["direction"]
    ): void => {
      setWorkspaceMenuOpen(false);
      setHandoffError(undefined);
      setHandoffDialog(direction);
      setProjectTargetPath("");
      setProjectSearch("");
      if (direction === "worktree-to-local") {
        setWorktreeHandoffStrategy(
          props.onMoveThreadToMainCheckout ? "keep-local-branch" : "move-branch",
        );
      }
      if (direction === "local-to-worktree" || direction === "worktree-to-worktree") {
        setLocalHandoffStrategy("detached-changes");
        setLeaveLocalBranch(branchOptions[0] ?? "");
        setLeaveSourceBranch("HEAD");
        setNewLocalBranch(buildHandoffBranchSuggestion(sourceBranch));
        setFreshBaseRef("");
        setFreshBranchName("");
      }
    };
    // A request answers once, and only while the menu it came from would
    // have offered it; a stale or refused one opens nothing.
    const handledHandoffRequestRef = useRef(props.workspaceHandoffRequest?.id);
    const workspaceHandoffRequest = props.workspaceHandoffRequest;
    const handoffRequestAllowed = workspaceHandoffRequest?.direction === "to-project"
      ? canMoveThreadProject
      : canHandoffThreadWorkspace;
    useEffect(() => {
      if (!workspaceHandoffRequest
        || handledHandoffRequestRef.current === workspaceHandoffRequest.id) return;
      handledHandoffRequestRef.current = workspaceHandoffRequest.id;
      if (handoffRequestAllowed) openHandoffDialog(workspaceHandoffRequest.direction);
      // openHandoffDialog is rebuilt every render; the request id gates this.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [workspaceHandoffRequest, handoffRequestAllowed]);
    const onWorkspaceHandoffAvailabilityChange = props.onWorkspaceHandoffAvailabilityChange;
    useEffect(() => {
      onWorkspaceHandoffAvailabilityChange?.({
        project: canMoveThreadProject,
        workspace: canHandoffThreadWorkspace,
      });
    }, [canHandoffThreadWorkspace, canMoveThreadProject, onWorkspaceHandoffAvailabilityChange]);
    useEffect(() => () => onWorkspaceHandoffAvailabilityChange?.(undefined), [onWorkspaceHandoffAvailabilityChange]);
    const handoffDialogRef = useModalDialog({
      open: Boolean(handoffDialog && threadWorkspace),
      onClose: () => {
        if (!handoffSubmitting) setHandoffDialog(undefined);
      },
    });

    const submitHandoff = async (): Promise<void> => {
      if (props.workspaceActionsBlocked || !threadWorkspace || !props.onHandoffThreadWorkspace) {
        return;
      }

      setHandoffSubmitting(true);
      setHandoffError(undefined);
      try {
        const freshFromBase = toNewWorktree && localHandoffStrategy === "fresh-from-base";
        const handoffStrategy = !toNewWorktree
          ? undefined
          : freshFromBase
            ? (freshBranchName.trim() ? "new-branch" : "detached-changes")
            : localHandoffStrategy as ThreadWorkspaceHandoffStrategy;
        if (handoffDialog === "to-project") {
          await props.onHandoffThreadWorkspace({
            direction: "to-project",
            targetPath: projectTargetPath.trim(),
          });
          setHandoffDialog(undefined);
          return;
        }
        if (keepLocalBranchSelected && props.onMoveThreadToMainCheckout) {
          await props.onMoveThreadToMainCheckout(threadWorkspace.sourcePath, handoffLockApproval(handoffWorktreeLock));
          setHandoffDialog(undefined);
          return;
        }
        await props.onHandoffThreadWorkspace({
          direction: handoffDialog!,
          ...(handoffStrategy ? { strategy: handoffStrategy } : {}),
          repositoryPath: threadWorkspace.repositoryPath,
          sourcePath: threadWorkspace.sourcePath,
          sourceBranch,
          ...(handoffDialog === "local-to-worktree" && handoffStrategy === "move-branch"
            ? { leaveLocalBranch: leaveLocalBranch || undefined }
            : {}),
          ...(fromWorktreeToNew && handoffStrategy === "move-branch"
            ? { leaveSourceBranch: leaveSourceBranch || "HEAD" }
            : {}),
          ...(toNewWorktree && handoffStrategy === "new-branch"
            ? { newBranchName: (freshFromBase ? freshBranchName.trim() : newLocalBranch) || undefined }
            : {}),
          ...(freshFromBase ? { baseRef: freshBaseRef } : handoffLockApproval(handoffWorktreeLock)),
        });
        setHandoffDialog(undefined);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // An owner that predates the keep-branch handoff answers
        // method_not_found; nothing moved. The text survives IPC, the code does not.
        const owner = props.thread?.federation?.instanceLabel ?? "the other machine";
        // New-worktree moves use their own method; the bridge names its refusal.
        setHandoffError(keepLocalBranchSelected && isOutdatedOwnerError(message)
          ? `${owner} runs an older PwrAgent that can only hand off by switching Local’s branch. Update PwrAgent on ${owner}, or choose Move ${sourceBranch ?? "the branch"} to Local.`
          : message.includes(HANDOFF_TO_NEW_WORKTREE_UNSUPPORTED_MESSAGE)
            ? `${owner} runs an older PwrAgent that cannot make this move. Update PwrAgent on ${owner}. Nothing moved.`
            : message);
      } finally {
        setHandoffSubmitting(false);
      }
    };

    const openWorkspaceApplication = async (
      application: DesktopApplicationDiscoveryCandidate,
    ): Promise<void> => {
      if (props.workspaceActionsBlocked) return;
      if (!props.desktopApi?.openApplication) {
        setApplicationOpenError("Desktop bridge is missing openApplication().");
        return;
      }
      if (!workspaceOpenPath) {
        setApplicationOpenError("No workspace path is available for this thread.");
        return;
      }

      setApplicationOpenError(undefined);
      try {
        await props.desktopApi.openApplication({
          applicationId: application.id,
          ...(props.thread?.federation?.ref.target || rendererFederationTarget
            ? {
                federationTarget:
                  props.thread?.federation?.ref.target ?? rendererFederationTarget,
              }
            : {}),
          kind: application.kind,
          targetPath: workspaceOpenPath,
        });
      } catch (error) {
        setApplicationOpenError(error instanceof Error ? error.message : String(error));
      }
    };

    const handoffDisabled =
      handoffSubmitting ||
      (handoffDialog === "to-project"
        ? !projectTargetPath.trim()
        : !keepLocalBranchSelected && !sourceBranch) ||
      (handoffDialog === "local-to-worktree" &&
        localHandoffStrategy === "move-branch" && !leaveLocalBranch) ||
      (fromWorktreeToNew &&
        localHandoffStrategy === "move-branch" && (!sourceBranch || sourceBranch === "HEAD")) ||
      (toNewWorktree &&
        localHandoffStrategy === "new-branch" && !newLocalBranch.trim()) ||
      (toNewWorktree &&
        localHandoffStrategy === "fresh-from-base" && !freshBaseRef.trim());

    const immediateSlashAction = (command: SlashCommandSuggestion): (() => void) | undefined => {
      // A saved prompt only fills the draft, whatever its name: one called
      // `compact` must not compact the thread, which is matched by name.
      if (command.promptBody !== undefined) return undefined;
      if (runOpensReviewPanel(command)) {
        return enterReviewComposer;
      }
      if (isComposerCompactSuggestion(command, compactCommand)) {
        return submitCompactThread;
      }
      if (command.id === "codex-mcp") {
        return () => showMcpInventory("toolsAndAuthOnly");
      }
      if (command.id === "codex-mcp-verbose") {
        return () => showMcpInventory("full");
      }
      return undefined;
    };

    const commitActiveAutocomplete = (key: string): void => {
      if (autocompleteKind === "skills") {
        const active = filteredSkills[activeSkillIndex] ?? filteredSkills[0];
        if (active) applySkill(active);
        return;
      }

      if (autocompleteKind === "directories") {
        applyDirectoryReference(
          filteredDirectoryRefs[activeDirectoryRefIndex] ?? filteredDirectoryRefs[0]!,
        );
        return;
      }

      if (autocompleteKind === "emoji") {
        const entry =
          emojiAutocomplete.options[emojiAutocomplete.activeIndex]
          ?? emojiAutocomplete.options[0];
        if (entry) {
          applyEmojiShortcode(entry.emoji);
        }
        return;
      }

      if (autocompleteKind === "hash-references") {
        const option =
          filteredHashReferenceOptions[activeHashReferenceIndex]
          ?? filteredHashReferenceOptions[0];
        if (option?.kind === "thread") {
          applyHashReference((index) =>
            createComposerThreadToken(
              resolveThreadSummaryReference(option.thread),
              index,
            ),
          );
          return;
        }
        if (option?.kind === "pull-request") {
          applyHashReference((index) =>
            createComposerPullRequestToken(option.pullRequest, index),
          );
        }
        return;
      }

      const command = filteredSlashCommands[activeSlashIndex];
      if (!command) return;
      const action = key === "Enter" ? immediateSlashAction(command) : undefined;
      if (action) {
        // A description-only hit is visible for discovery. Bare "/" and any
        // name or alias prefix, or an explicit choice in this listbox, run it.
        const typedNamePrefix = slashTrigger
          && slashCommandMatchesText(command, `/${slashTrigger.query.toLowerCase()}`, "prefix");
        if (selectedSlashIndex >= 0 || typedNamePrefix) {
          void action();
        }
        return;
      }
      applySlashCommand(command);
    };

    const restoreDeletedSkillToken = (
      event: ReactKeyboardEvent<HTMLElement>,
    ): boolean => {
      if (
        event.key.toLowerCase() !== "z" ||
        (!event.metaKey && !event.ctrlKey) ||
        event.shiftKey ||
        deletedSkillTokenHistoryRef.current.length === 0
      ) {
        return false;
      }

      const previous = deletedSkillTokenHistoryRef.current.pop()!;
      event.preventDefault();
      setDraft(previous.draft);
      setSkillTokens(previous.skillTokens);
      setEditorDocument(undefined);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(
          previous.selectionStart,
          previous.selectionStart,
        );
      });
      return true;
    };

    const dismissableHashReferenceStart = autocompleteKind === "hash-references"
      ? hashReferenceTrigger?.start
      : undefined;
    const dismissHashReferenceAt = hashReferenceDismissal.dismiss;
    const dismissAutocomplete = useCallback((restoreFocus = false): void => {
      if (!autocompleteKey) {
        return;
      }
      if (dismissableHashReferenceStart !== undefined) {
        dismissHashReferenceAt(dismissableHashReferenceStart);
      } else {
        setDismissedAutocompleteKey(autocompleteKey);
      }
      setActiveSkillIndex(0);
      setSelectedSlashId(undefined);
      setActiveDirectoryRefIndex(0);
      clearHashReferenceSelection();
      emojiAutocomplete.setActiveIndex(0);
      if (restoreFocus) {
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    }, [
      autocompleteKey,
      clearHashReferenceSelection,
      dismissHashReferenceAt,
      dismissableHashReferenceStart,
      emojiAutocomplete.setActiveIndex,
    ]);

    const handleAutocompleteKeyDown = (
      event: ReactKeyboardEvent<HTMLElement>,
    ): void => {
      const composing = Boolean(
        (event as { isComposing?: boolean }).isComposing
        || event.nativeEvent?.isComposing
        || event.keyCode === 229,
      );
      if (composing) {
        return;
      }
      if (!hasAutocompleteOptions && event.key !== "Escape") {
        return;
      }

      if (autocompleteKind === "slash" && isSkillOriginShortcut(event)) {
        const skill = filteredSlashCommands[activeSlashIndex]?.skill;
        const anchor = autocompleteOptionRefs.current[activeSlashIndex];
        if (skill && anchor && skillOriginCard.openFromKeyboard(skill, anchor, event.currentTarget)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
      }

      const updateActiveAutocompleteIndex = (
        updater: (current: number) => number,
      ): void => {
        if (autocompleteKind === "skills") {
          setActiveSkillIndex(updater);
        } else if (autocompleteKind === "directories") {
          setActiveDirectoryRefIndex(updater);
        } else if (autocompleteKind === "emoji") {
          emojiAutocomplete.setActiveIndex(updater);
        } else if (autocompleteKind === "hash-references") {
          selectHashReferenceOption(updater(activeHashReferenceIndex));
        } else {
          setSelectedSlashId(filteredSlashCommands[updater(activeSlashIndex)]?.id);
        }
      };

      const getAutocompletePageStep = (): number => {
        const list = autocompleteListRef.current;
        const option = autocompleteOptionRefs.current.find(Boolean);
        const optionHeight = option?.getBoundingClientRect().height ?? 0;
        if (list && optionHeight > 0) {
          return Math.max(1, Math.floor(list.clientHeight / optionHeight));
        }
        return Math.max(1, Math.min(6, autocompleteLength - 1));
      };

      if (event.key === "ArrowDown") {
        event.preventDefault();
        updateActiveAutocompleteIndex((current) =>
          Math.min(current + 1, autocompleteLength - 1)
        );
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        updateActiveAutocompleteIndex((current) => Math.max(current - 1, 0));
        return;
      }

      if (event.key === "PageDown") {
        event.preventDefault();
        const pageStep = getAutocompletePageStep();
        updateActiveAutocompleteIndex((current) =>
          Math.min(current + pageStep, autocompleteLength - 1)
        );
        return;
      }

      if (event.key === "PageUp") {
        event.preventDefault();
        const pageStep = getAutocompletePageStep();
        updateActiveAutocompleteIndex((current) => Math.max(current - pageStep, 0));
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        dismissAutocomplete(true);
        return;
      }

      const optionHasFocus = event.currentTarget instanceof HTMLButtonElement;
      if (
        (event.key === "Tab" && !event.shiftKey) ||
        event.key === "Enter" ||
        (event.key === " " && optionHasFocus)
      ) {
        if (event.key === "Enter" && event.shiftKey) {
          return;
        }
        event.preventDefault();
        commitActiveAutocomplete(event.key);
      }
    };

    // Autocomplete stays open when focus moves into the transcript, so Escape
    // must dismiss it at window scope instead of relying on the editor handler.
    useEffect(() => {
      if (!autocompleteKind) {
        return;
      }
      const dismissOnEscape = (event: globalThis.KeyboardEvent): void => {
        if (event.key !== "Escape" || event.defaultPrevented) {
          return;
        }
        event.preventDefault();
        dismissAutocomplete();
      };
      window.addEventListener("keydown", dismissOnEscape);
      return () => window.removeEventListener("keydown", dismissOnEscape);
    }, [autocompleteKind, dismissAutocomplete]);

    // Backend availability gates submission and remote actions, not the draft.
    // Keeping the editor live lets an operator inspect, copy, revise, or remove
    // durable text and attachments while federation reconnects.
    const composerDisabled = false;
    const launchpadMachine = props.launchpadMachine;
    const launchpadRemoteMachineLabel = launchpadMachine?.currentInstanceId
      ? launchpadMachine.targets.find(
        (target) => target.instanceId === launchpadMachine.currentInstanceId,
      )?.label ?? launchpadMachine.currentInstanceId
      : undefined;
    // The reply box doubles as a place to teach one feature at a time.
    const composerTip = useComposerTip(isLaunchpad ? undefined : composerScopeKey, draft.length === 0);
    const composerPlaceholder = launchpadSubmitting
      ? "Queue a follow-up while this thread starts"
      : isLaunchpad
      ? `${subthreadParentTitle
        ? `Start a sub-thread of ${subthreadParentTitle}`
        : `Start a new thread in ${props.launchpad?.directoryLabel ?? "this directory"}`}${
        launchpadRemoteMachineLabel ? ` on ${launchpadRemoteMachineLabel}` : ""
      }`
      : props.replyMachineLabel
      ? `Reply on ${props.replyMachineLabel}…`
      : composerTip ?? "Reply to this thread";
    const handleComposerChange = (
      nextDraft: string,
      nextSkillTokens?: ComposerSkillToken[],
      metadata?: ComposerInputChangeMetadata,
    ): void => {
      recordRendererUpdate(RendererUpdateEvent.composerChange, isLaunchpad ? "new-thread" : "reply");
      if (!recoveringDraftRef.current) {
        recoveryCycleRef.current = undefined;
        recoveryEligibilityVersionRef.current += 1;
      }
      const pendingProgrammaticChange =
        pendingProgrammaticComposerChangeRef.current;
      if (pendingProgrammaticChange && nextSkillTokens) {
        const nextSkillTokensSignature =
          getComposerSkillTokensSignature(nextSkillTokens);
        if (
          nextDraft === pendingProgrammaticChange.staleDraft &&
          nextSkillTokensSignature ===
            pendingProgrammaticChange.staleSkillTokensSignature
        ) {
          return;
        }
        pendingProgrammaticComposerChangeRef.current = undefined;
      }

      const deletedSkillTokenHistoryEntry =
        nextSkillTokens &&
        nextSkillTokens.length < skillTokens.length
          ? (() => {
              const nextTokenIds = new Set(
                nextSkillTokens.map((token) => token.id),
              );
              const deletedToken = skillTokens.find(
                (token) => !nextTokenIds.has(token.id),
              );
              return deletedToken
                ? {
                    draft,
                    selectionStart: deletedToken.index,
                    skillTokens,
                  }
                : undefined;
            })()
          : undefined;
      const storedSkillTokens = nextSkillTokens ?? skillTokens;
      updateVisibleDraft(nextDraft, nextSkillTokens);
      setEditorDocument(metadata?.editorDocument);
      saveComposerDraftSnapshot(composerScopeKey, {
        draft: nextDraft,
        editorDocument: metadata?.editorDocument,
        imageAttachments,
        fileAttachments,
        skillTokens: storedSkillTokens,
        ...(rewoundPromptScope === composerScopeKey ? { rewoundPrompt: true } : {}),
      });
      if (deletedSkillTokenHistoryEntry) {
        deletedSkillTokenHistoryRef.current.push(deletedSkillTokenHistoryEntry);
      }
      if (nextDraft.trim() !== "/review") {
        setReviewConfig(undefined);
      }
      setSendError(undefined);
    };
    const handleComposerClick = (): void => {
      setActiveSkillIndex(0);
      setSelectedSlashId(undefined);
      setActiveDirectoryRefIndex(0);
      emojiAutocomplete.setActiveIndex(0);
    };
    const handlePlainComposerKeyDown = (
      event: ReactKeyboardEvent<HTMLElement>,
    ): void => {
      if (
        event.defaultPrevented
        || (event as { isComposing?: boolean }).isComposing
        || event.nativeEvent?.isComposing
        || event.keyCode === 229
      ) {
        return;
      }

      // The `/` picker's arrows switch tabs before anything else reads them,
      // and an empty tab keeps Enter from sending the bare `/`.
      if (autocompleteKind === "slash") {
        const action = slashPickerKeyAction({
          event,
          query: slashTrigger?.query ?? "",
          atEnd: (inputRef.current?.selectionEnd ?? draft.length)
            >= (inputRef.current?.value ?? draft).length,
          tab: slashPicker.tab,
          tabHasOptions: hasAutocompleteOptions,
        });
        if (action) {
          event.preventDefault();
          if (action.type === "switch") {
            slashPicker.setChosenTab(action.tab);
            setSelectedSlashId(undefined);
          }
          return;
        }
      }

      // A picked prompt's {{fields}}: Tab and Shift+Tab move between them.
      if (!autocompleteKind && inputRef.current && slashPicker.fields.claimKey(event, inputRef.current)) return;

      // An open autocomplete keeps Enter and Escape for its own options.
      if (
        event.key === "Enter" && !event.shiftKey && !event.altKey && !hasAutocompleteOptions
        && finishDictationInsteadOfSubmitting()
      ) {
        event.preventDefault();
        return;
      }
      if (event.key === "Escape" && !autocompleteKind && dictation.phase !== "idle") {
        event.preventDefault();
        cancelDictation();
        return;
      }

      if (!hasAutocompleteOptions) {
        const liveHasComposerContent = Boolean(
          (inputRef.current?.value ?? draft).trim() ||
            (inputRef.current?.skillTokenCount ?? skillTokens.length) > 0,
        );
        const liveHasAnyComposerContent =
          liveHasComposerContent ||
          imageAttachments.length > 0 ||
          fileAttachments.length > 0;
        const recoveryCycle = recoveryCycleRef.current;
        const liveSelectionAtStart =
          inputRef.current?.isSelectionAtStart
          ?? ((inputRef.current?.selectionStart ?? 0) === 0
            && (inputRef.current?.selectionEnd ?? 0) === 0);
        const canCycleActiveRecovery =
          recoveryCycle?.scopeKey === composerScopeKey && liveSelectionAtStart;
        if (recoveryCycle && !canCycleActiveRecovery) {
          recoveryCycleRef.current = undefined;
          recoveryEligibilityVersionRef.current += 1;
        }
        if (
          recoveryCycle &&
          canCycleActiveRecovery &&
          liveHasAnyComposerContent &&
          event.key !== "ArrowUp" &&
          event.key !== "ArrowDown"
        ) {
          recoveryCycleRef.current = undefined;
          recoveryEligibilityVersionRef.current += 1;
        }
        if (
          event.key === "ArrowUp" &&
          (!liveHasComposerContent || canCycleActiveRecovery) &&
          (imageAttachments.length === 0 || canCycleActiveRecovery) &&
          (fileAttachments.length === 0 || canCycleActiveRecovery)
        ) {
          event.preventDefault();
          void recoverPreviousComposerDraft();
          return;
        }
        if (
          event.key === "ArrowDown" &&
          liveHasAnyComposerContent &&
          canCycleActiveRecovery &&
          (imageAttachments.length === 0 || canCycleActiveRecovery) &&
          (fileAttachments.length === 0 || canCycleActiveRecovery)
        ) {
          event.preventDefault();
          recoverNextComposerDraft();
          return;
        }

        if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          const delivery = resolveEnterDelivery({
            accel: isPlatformPrimaryAccel(event),
            canSteer: steerFirst,
            preferSteer,
          });
          void submitTurn(delivery === "steer" ? "steer" : "default", {
            restoreComposerFocus: true,
          });
        }
        return;
      }

      handleAutocompleteKeyDown(event);
    };
    const handleTiptapComposerKeyDown = (
      event: ReactKeyboardEvent<HTMLDivElement>,
    ): void => {
      if (event.defaultPrevented) {
        return;
      }

      if (restoreDeletedSkillToken(event)) {
        return;
      }

      handlePlainComposerKeyDown(event);
    };

    const pdfPreviewPathSet = new Set(
      pdfPreviewReferences.map((reference) => reference.path),
    );
    const visibleFileAttachments = fileAttachments.filter(
      (attachment) => !pdfPreviewPathSet.has(attachment.path),
    );
    const hasVisibleAttachments =
      imageAttachments.length > 0
      || visibleFileAttachments.length > 0
      || pdfPreviewReferences.length > 0
      || remoteFileUploads.uploads.length > 0;
    const remoteUploadTargetLabel = remoteFilePushTarget?.label ?? "the owning machine";
    const uploadingRemoteFileCount = remoteFileUploads.uploads.filter(
      (upload) => upload.status === "uploading",
    ).length;
    const failedRemoteFileUploads = remoteFileUploads.uploads.filter(
      (upload) => upload.status === "failed",
    );
    // The strip is one gallery: every thumbnail that expands, in the order it
    // is drawn — pasted images, then PDF page previews that are ready. A sent
    // message's images page with the arrow keys; these must too, or the same
    // pair of screenshots behaves differently before and after Send.
    const stripLightboxItems = expandedStripItemKey
      ? composerStripLightboxItems(
          imageAttachments,
          pdfPreviewReferences,
          composerPdfPreviewStates,
        )
      : [];
    const expandedStripIndex = stripLightboxItems.findIndex(
      (item) => item.key === expandedStripItemKey,
    );
    const expandedStripItem = stripLightboxItems[expandedStripIndex];
    const previousStripItem = stripLightboxItems[expandedStripIndex - 1];
    const nextStripItem = stripLightboxItems[expandedStripIndex + 1];

    const environmentSetup = props.environmentSetup;
    const environmentSetupRetryId =
      environmentSetup?.status === "failed" && environmentSetup.phase === "setup"
        ? environmentSetup.environmentId
        : undefined;

    const composerErrorEntries: readonly ComposerErrorEntry[] = [
      ...(goalControls.error ? [goalControls.error] : []),
      {
        id: "skills",
        label: "Couldn't load skills",
        message: props.skillError,
        onDismiss: props.onClearSkillError,
      },
      {
        id: "launchpad",
        label: parseUnavailableModelError(props.launchpadError) ? "Model unavailable" : "Couldn't start thread",
        message: formatComposerUnavailableModelError(
          props.launchpadError,
          backend ? formatBackendLabel(backend.kind, props.backends) : undefined,
          false,
        ),
        onDismiss: props.onClearLaunchpadError,
      },
      {
        id: "launchpad-configuration",
        label: "Couldn't load thread settings",
        message: props.launchpadConfigurationError,
        dismissible: false,
        retry: props.onReloadLaunchpadConfiguration ? {
          label: "Reload thread settings",
          onClick: () => { void props.onReloadLaunchpadConfiguration?.(); },
        } : undefined,
      },
      {
        id: "action",
        label: parseUnavailableModelError(sendError) ? "Model unavailable" : "Action failed",
        message: formatComposerUnavailableModelError(
          sendError,
          backend ? formatBackendLabel(backend.kind, props.backends) : undefined,
          Boolean(props.thread && !props.launchpad),
        ),
        occurrence: sendErrorState?.occurrence,
        onDismiss: clearSendError,
      },
      {
        // The no-speech notice is not a failure; the dictation feedback
        // row shows it and it leaves on its own.
        id: "dictation",
        label: "Dictation failed",
        message: dictation.error === NO_SPEECH_NOTICE ? undefined : dictation.error,
        onDismiss: dictation.dismissError,
      },
      {
        id: "environment",
        label: "Environment error",
        message: environmentError?.message,
        occurrence: environmentError?.occurrence,
        onDismiss: clearEnvironmentError,
      },
      {
        // The thread's failed environment choice, from this composer or
        // Details › Thread › Environment. Its own entry, so a Run command's
        // failure neither hides it nor dismisses it.
        id: "environment-selection",
        label: "Environment error",
        // A failed setup command rejects `setCodexThreadEnvironment`, and the
        // setup row already shows that failure with its full output: one
        // surface per error. Only a failure for the same environment is
        // claimed, so a different selection's error still reports here. The
        // row clears this error when it is dismissed, so it cannot reappear.
        // With no row (no progress stream reached this window), the error row
        // is the only report and stays.
        message:
          environmentSetup?.status === "failed"
          && threadEnvFailure?.environmentId !== undefined
          && threadEnvFailure.environmentId === environmentSetup.environmentId
            ? undefined
            : threadEnvFailure?.message,
        occurrence: threadEnvFailure?.occurrence,
        onDismiss: () => {
          if (props.thread && threadEnvFailure) {
            threadEnvSelections.dismiss(props.thread, threadEnvFailure);
          }
        },
      },
      {
        id: "agent-thread",
        label: "Couldn't change agent",
        message: agentThreadErrorState?.message,
        occurrence: agentThreadErrorState?.occurrence,
        onDismiss: clearAgentThreadError,
      },
      {
        id: "job-monitor-creation",
        label: "Couldn't change Job Monitors",
        message: jobMonitorCreationErrorState?.message,
        occurrence: jobMonitorCreationErrorState?.occurrence,
        onDismiss: clearJobMonitorCreationError,
      },
      {
        id: "agent-change",
        label: "Agent change failed",
        message: props.thread?.agentChange?.error
          ? formatAgentChangeStatus(props.thread.agentChange)
          : undefined,
        occurrence: props.thread?.agentChange?.requestedAt,
      },
      {
        id: "open-application",
        label: "Couldn't open application",
        message: applicationOpenErrorState?.message,
        occurrence: applicationOpenErrorState?.occurrence,
        onDismiss: clearApplicationOpenError,
      },
      {
        id: "execution-mode",
        label: "Couldn't change access",
        message: props.setExecutionModeError,
        onDismiss: props.onClearExecutionModeError,
      },
      {
        id: "model-settings",
        label: parseUnavailableModelError(props.threadModelSettingsError) ? "Model unavailable" : "Couldn't change model settings",
        message: formatComposerUnavailableModelError(
          props.threadModelSettingsError,
          backend ? formatBackendLabel(backend.kind, props.backends) : undefined,
          Boolean(props.thread && !props.launchpad),
        ),
        onDismiss: props.onClearThreadModelSettingsError,
      },
      {
        id: "add-directory",
        label: "Couldn't add directory",
        message: props.pickDirectoryError,
        onDismiss: props.onClearPickDirectoryError,
      },
    ];
    return {
      tokenMiserEnabled,
      tokenMiserDefaultEnabled,
      currentSettings,
      backgroundPrPollingEnabled,
      prAutoDispatchAllowed,
      prAutoDispatchAvailable,
      modelOptions,
      selectedModelOption,
      imagesSupported,
      imagesUnsupportedLabel,
      supportsReasoning,
      selectedReasoningEffort,
      profileModelOption,
      profileReasoningOptions,
      profileReasoningEffort,
      launchpadDiffersFromProfileDefaults,
      supportsFast,
      fastModeOff,
      speedOptions,
      selectedSpeed,
      selectedServiceTier,
      providerAccessControl,
      providerOptions,
      providerPickerEntries,
      launchpadModelScope,
      modelMenuFootnote,
      reviewerBackendOptions,
      reviewerOverridesSupported,
      reviewerAuthorityKey,
      reviewerSelection,
      reviewerModelOptions,
      reviewerReasoningOptions,
      reviewerOverridden,
      reviewOwnerSummary,
      reviewAutoFixSupported,
      reviewAutoFixChecked,
      reviewRunModeDecision,
      reviewSubmissionUnavailable,
      reviewPullRequestWorkspaceNote,
      resolvableReviewerRecents,
      activeReviewerRecentIndex,
      patchReviewer,
      workspaceLabel,
      supportsSteering,
      supportsInterruptSteer,
      launchpadSubmitting,
      subthreadParentTitle,
      scheduledSendOptions,
      sendButtonDisabled,
      cyberBlocksSubmit,
      scheduleButtonDisabled,
      scheduleAffordanceVisible,
      scheduleToggleVisible,
      effectiveScheduledSendAt,
      submitButtonLabel,
      preferSteer,
      steerFirst,
      forkInlineHint,
      forkInlineCompletion,
      commandChip,
      commandInlineHint,
      submitTooltip,
      turnSendActionsVisible,
      turnBackendLabel,
      steerUnavailableReason,
      interruptOffered,
      interruptUnavailableReason,
      pendingSteerReason,
      launchpadWorkspaceOptions,
      launchpadWorkspaceValue,
      launchpadBranchPickerOptions,
      launchpadCodexEnvironmentOptions,
      selectedCodexEnvironment,
      threadEnvironment,
      threadCodexEnvironmentActions,
      threadCodexEnvironmentPickerOptions,
      selectedThreadCodexAction,
      threadEnvironmentBusy,
      threadEnvironmentValue,
      threadWorkspace,
      showPrAutoDispatchToggle,
      threadAutoFix,
      environmentMenuAction,
      workspaceOpenPath,
      editorApplication,
      terminalApplication,
      sourceBranch,
      keepLocalBranchAvailable,
      keepLocalBranchSelected,
      localCheckoutBranch,
      leaveLocalBranchOptions,
      branchOptions,
      freshBaseOptions,
      freshBaseRef,
      canMoveThreadProject,
      canHandoffThreadWorkspace,
      toNewWorktree,
      fromWorktreeToNew,
      openHandoffDialog,
      handoffDialogRef,
      submitHandoff,
      openWorkspaceApplication,
      handoffDisabled,
      handoffWorktreeLock,
      leaveSourceBranchOptions,
      dismissAutocomplete,
      handleAutocompleteKeyDown,
      composerDisabled,
      launchpadMachine,
      composerPlaceholder,
      handleComposerChange,
      handleComposerClick,
      handleTiptapComposerKeyDown,
      visibleFileAttachments,
      hasVisibleAttachments,
      remoteUploadTargetLabel,
      uploadingRemoteFileCount,
      failedRemoteFileUploads,
      stripLightboxItems,
      expandedStripIndex,
      expandedStripItem,
      previousStripItem,
      nextStripItem,
      environmentSetup,
      environmentSetupRetryId,
      composerErrorEntries,
    };
  }


  // React development JSX captures a stack for every element. Keep these
  // frames small and render after the controller has returned. Call helpers
  // directly so their identity never remounts the editor or its menus.
  function renderComposerBand(): ReactNode {
    const queuedPermissionLabel = formatQueuedPermissionLabel(props.thread, backend);
    const sessionModel = readAcpSelectedModel(props.thread?.acpRuntime);
    const quotaLabels = new Map<number, string>();
    const alias = isRetiredDaybreakAlias(currentSettings?.model);
    return (
      <div className="composer__band">
      {/* A send to another machine holds this thread; say so above all else,
          since the input below cannot start a turn until it finishes. */}
      <ThreadHandoffComposerBand
        threadKey={props.thread ? threadSummaryIdentityKey(props.thread) : undefined}
      />
      <ComposerUnavailableRow
        backendUnavailable={Boolean(
          props.disabled && backend?.available === false && !backend.discoveryPending,
        )}
        launchpad={Boolean(props.launchpad)}
        unavailableLabel={props.unavailableLabel}
        unavailableReason={props.unavailableReason}
        unavailableTone={props.unavailableTone}
      />
      {alias ? (
        <div className="composer__queued composer__queued--unavailable" role="alert">
          <span>This model has retired.</span>
          <button className="composer__secondary-action" type="button" onClick={(event) => {
            event.currentTarget.closest(".composer")?.querySelector<HTMLButtonElement>("#composer-model")?.click();
          }}>Choose model</button>
        </div>
      ) : accessHold.notice ?? <ComposerUnavailableModelRow
        model={
          props.thread
          && !props.launchpad
          && currentSettings?.model
          && modelOptions.length > 0
          && !findModelOption(modelOptions, currentSettings.model)
            ? currentSettings.model
            : undefined
        }
        providerLabel={
          backend ? formatBackendLabel(backend.kind, props.backends) : undefined
        }
      />}
      {/* Topmost in the band after that: ambient agent work the operator did not just
          launch. Env action rows sit below it, nearer the input, because they
          carry the Stop the operator is most likely to reach for. */}
      <ActiveSubAgentsStrip
        desktopApi={props.desktopApi}
        onRefreshNavigation={props.onRefreshNavigation}
        thread={props.thread}
      />

      {/* Decision batches run in the owner's decisions service, not as
          sub-agents, so they get their own strip in the same band. */}
      <ActiveDecisionBatchesStrip
        desktopApi={props.desktopApi}
        thread={props.thread}
      />

      {/* Same band, same reasoning: automation runs fire without the operator
          asking, so only the in-flight and the broken get their eyeline. */}
      <ActiveAutomationRunsStrip
        desktopApi={props.desktopApi}
        thread={props.thread}
      />

      {renderComposerEnvironmentSetup()}

      {props.showEnvActionAnchors === false ? null : (
        <EnvActionAnchorList
          runtime={props.thread?.codexEnvironmentRuntime}
          hiddenRunIds={props.hiddenEnvActionRunIds}
          onDismissRun={props.onDismissEnvActionRun}
          onMoveToSidebar={props.onMoveEnvActionsToSidebar}
          onStopRun={props.onStopEnvActionRun}
        />
      )}

      <ComposerErrorRail
        scopeKey={composerScopeKey}
        failureScope={failureScope}
        dismissalRegistry={draftStore.errorDismissals}
        desktopApi={props.desktopApi}
        entries={composerErrorEntries}
      />

      {goalControls.state?.goal && (
        <ComposerGoalStrip
          key={localGoalThreadId}
          goal={goalControls.state.goal}
          pausedForMessage={goalControls.state.pausedForMessage}
          activationQueued={goalControls.state.activationQueued}
          activationHoldReason={goalControls.state.activationHoldReason}
          busy={goalControls.busy}
          showCount={goalControls.showCount}
          onCommand={(command) => { void goalControls.run(command, goalNotice); }}
        />
      )}
      {goalControls.confirmation && (
        <ComposerGoalConfirmation
          confirmation={goalControls.confirmation}
          onCancel={goalControls.dismissConfirmation}
          onConfirm={() => {
            const confirmation = goalControls.confirmation;
            if (!confirmation) return;
            goalControls.dismissConfirmation();
            void goalControls.run(confirmation.command, goalNotice, confirmation.onAccepted, confirmation.objective);
          }}
        />
      )}

      {pendingSteer ? (
        <div
          className="composer__queued composer__queued--steer"
          role="group"
          aria-label="Pending steer message"
        >
          <div className="composer__queued-copy">
            <span className="composer__queued-label">
              {pendingSteer.status === "steering"
                ? pendingSteer.delivery === "now" ? "Interrupting" : "Steering now"
                : pendingSteer.status === "queued"
                  ? "Queued by Grok"
                  : pendingSteer.delivery === "now"
                    ? "Pending interrupt"
                    : "Pending steer"}
            </span>
            <span className="composer__queued-text">
              <QueuedMessagePreview text={formatDraftPreview(pendingSteer)} />
            </span>
          </div>
          <QueuedImageAttachments
            attachments={pendingSteer.imageAttachments}
            large
            onFallbackFocus={focusComposerInput}
          />
          <div className="composer__queued-actions">
            {pendingSteer.status === "pending" ? (
              <>
                {/* An answer to an agent's question was never a draft, and
                    editing it would replace the operator's own. */}
                {parseCodexAsyncQuestionReply(pendingSteer.text) ? null : (
                  <button
                    className="composer__secondary-action"
                    type="button"
                    onClick={() => {
                      setComposerDraftFromCanonical(pendingSteer.text);
                      setImageAttachments(pendingSteer.imageAttachments);
                      setFileAttachments(pendingSteer.fileAttachments);
                      setPendingSteer(undefined);
                      requestAnimationFrame(() => inputRef.current?.focus());
                    }}
                  >
                    Edit
                  </button>
                )}
                <button
                  className="composer__secondary-action"
                  type="button"
                  onClick={() => {
                    setPendingSteer(undefined);
                  }}
                >
                  Delete
                </button>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {queuedPermissionLabel ? (
        <div
          className="composer__queued composer__queued--permissions"
          role="group"
          aria-label="Queued permissions change"
        >
          <div className="composer__queued-copy">
            <span className="composer__queued-label">Permissions queued</span>
            <span className="composer__queued-text">
              Will switch to{" "}
              {queuedPermissionLabel} when
              the current turn ends
            </span>
          </div>
          <div className="composer__queued-actions">
            <button
              className="composer__secondary-action"
              type="button"
              disabled={!props.onCancelExecutionModeQueue}
              onClick={() => {
                void props.onCancelExecutionModeQueue?.();
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      <ComposerQueuedAgentRow
        agentChange={props.thread?.agentChange}
        canCancel={Boolean(props.desktopApi?.setThreadAgent)}
        cancelling={agentThreadSaving}
        onCancel={() => {
          void changeAgentThread(Boolean(props.thread?.agent));
        }}
      />

      {prAutoDispatchPending ? (
        <div
          className="composer__queued composer__queued--scheduled"
          role="group"
          aria-label="Scheduled PR auto-fix"
        >
          <div className="composer__queued-copy">
            <span className="composer__queued-label">
              {!backgroundPrPollingEnabled
                ? "Auto-fix PR paused"
                : !prAutoDispatchAllowed
                  ? "Auto-fix PR disabled"
                  : `Auto-fix PR in ${formatScheduledSendCountdown(
                      prAutoDispatchPending.scheduledAt,
                      scheduleNow,
                    )}`}
            </span>
            <span className="composer__queued-text">
              #{prAutoDispatchPending.prNumber} · {prAutoDispatchPending.eventKinds
                .map((kind) =>
                  kind === "ci-failure" ? "CI failed" : "merge conflict",
                )
                .join(" + ")}
              {prAutoDispatchPending.prTitle
                ? ` · ${prAutoDispatchPending.prTitle}`
                : ""}
            </span>
          </div>
          <div className="composer__queued-actions">
            <button
              className="composer__secondary-action"
              type="button"
              disabled={
                !prAutoDispatchAvailable
                || !props.onSendThreadPrAutoDispatchNow
              }
              onClick={() => {
                void props.onSendThreadPrAutoDispatchNow?.(
                  prAutoDispatchPending.fingerprint,
                );
              }}
            >
              Send now
            </button>
            <button
              className="composer__secondary-action"
              type="button"
              disabled={!props.onCancelThreadPrAutoDispatch}
              onClick={() => {
                void props.onCancelThreadPrAutoDispatch?.(
                  prAutoDispatchPending.fingerprint,
                );
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {queuedTurns.map((queued, index) => {
        const queuedScopeKey = composerScopeKey;
        // The send waits for a hibernated checkout's restore, then starts.
        const waitingForCheckout = props.thread?.workspaceHibernated?.restoring === true;
        const backendOwned = Boolean(
          queued.backendQueuePending
          || queued.queueEntryId
          || queued.scheduledActionId,
        );
        const reviewer = queued.reviewCommand?.reviewer;
        const quotaBackend = reviewer && reviewer.backend !== backend?.kind
          ? backendsByKind.get(reviewer.backend)
          : backend;
        const quotaModel = queued.model ?? reviewer?.model ?? (quotaBackend === backend ? sessionModel : undefined);
        const deadline = quotaBackend && quotaDeadlineForPool(quotaBackend, antigravityModelPool(quotaModel));
        const heldForQuota = deadline !== undefined && backendOwned && !queued.paused
          && (!queued.scheduledActionId || queued.manualReleaseRequired);
        if (heldForQuota && !quotaLabels.has(deadline)) {
          quotaLabels.set(deadline, `Held · try again at ${new Date(deadline).toLocaleString([], {
            month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit",
          })}`);
        }
        const scheduledSendAt = getFutureScheduledSendAt(
          queued.scheduledSendAt,
          scheduleNow,
        );
        const concurrencyWaitLabel = queued.concurrencyWait
          ? formatProviderConcurrencyWaitLabel(queued.concurrencyWait)
          : undefined;
        const queuedLabel = queued.steerDelivery === "sending"
          ? "Steering…"
          : queued.steerDelivery === "accepted"
          ? "Waiting for transcript"
          : queued.waitingForScheduledActionId
          ? "Waiting for scheduled first message"
          : queued.steerWhenReady
          ? "Steer when ready"
          : heldForQuota
          ? quotaLabels.get(deadline)
          : queued.manualReleaseRequired
          ? "Held for retry"
          : queued.paused && queued.holdReason
          ? "Held"
          : concurrencyWaitLabel
          ? concurrencyWaitLabel
          : queued.errorMessage
          ? "Failed to send"
          : scheduledSendAt
          ? `Scheduled · sends in ${formatScheduledSendCountdown(scheduledSendAt, scheduleNow)}`
          : waitingForCheckout
          ? "Waiting for checkout"
          : undefined;
        const failed = Boolean(queued.errorMessage || queued.manualReleaseRequired);
        const movable = queuedReorder.canMove(queued.id);
        const queuedRawPreview = formatDraftPreview(queued);
        const queuedTitle =
          queuedReorderRows[index]?.title
          ?? queued.title
          ?? formatQueuedMessagePreviewPlainText(queuedRawPreview, threadLinks);

        return (
          <div
            className={[
              "composer__queued",
              "composer__queued--message",
              scheduledSendAt ? "composer__queued--scheduled" : "",
              failed ? "composer__queued--failed" : "",
              queued.paused ? "composer__queued--paused" : "",
              concurrencyWaitLabel ? "composer__queued--waiting-slot" : "",
              queuedLabel === "Waiting for checkout" ? "composer__queued--waiting-checkout" : "",
              // Rows waiting on an answer keep their actions on screen.
              failed || scheduledSendAt || queued.paused || concurrencyWaitLabel
                ? "composer__queued--pinned-actions"
                : "",
              queuedBandHasMovableRow ? "composer__queued--reorderable" : "",
              movable ? "composer__queued--movable" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            data-queued-reorder-id={queued.id}
            onKeyDown={(event) => queuedReorder.onKeyDown(event, queued.id)}
            onPointerDown={(event) => queuedReorder.onPointerDown(event, queued.id)}
            role="group"
            aria-label={
              queued.paused && queued.holdReason
                ? index === 0
                  ? "Held queued message"
                  : `Held queued message ${index + 1}`
                : queued.paused
                ? index === 0
                  ? "Paused queued message"
                  : `Paused queued message ${index + 1}`
                : queued.manualReleaseRequired || heldForQuota
                ? index === 0
                  ? "Held queued message"
                  : `Held queued message ${index + 1}`
                : scheduledSendAt
                ? index === 0
                  ? "Scheduled message"
                  : `Scheduled message ${index + 1}`
                : index === 0
                  ? "Queued message"
                  : `Queued message ${index + 1}`
            }
            key={queued.id}
          >
            <QueuedMessageInspector
              load={() => readQueuedMessage(queued)}
              desktopApi={props.desktopApi}
              onFallbackFocus={focusComposerInput}
              leading={queuedBandHasMovableRow ? (
                // A row that cannot move keeps the slot, so every chevron in
                // the band stays on one line.
                movable ? (
                  <QueuedRowGrip title={queuedTitle} />
                ) : (
                  <span className="composer__queued-grip composer__queued-grip--empty" aria-hidden="true" />
                )
              ) : null}
              detail={
                queued.errorMessage || queued.holdReason ? (
                  <div className="composer__queued-detail">
                    {queued.errorMessage ? (
                      <LinkedTurnFailureMessage scope={failureScope} className="composer__queued-error" message={queued.errorMessage} />
                    ) : null}
                    {queued.holdReason ? (
                      <LinkedTurnFailureMessage scope={failureScope} className="composer__queued-error" message={queued.holdReason} />
                    ) : null}
                  </div>
                ) : null
              }
              actions={<>
              {queued.paused ? (
                <button
                  className="composer__secondary-action"
                  disabled={!canResumeQueuedTurn(queued, ownerCanPauseQueuedTurns)}
                  type="button"
                  onClick={() => {
                    setQueuedTurnPaused(queued, false);
                  }}
                >
                  Resume
                </button>
              ) : isLaunchpad ? (
                supportsSteering && !queued.reviewCommand ? (
                  <button
                    className="composer__secondary-action"
                    disabled={queued.backendQueuePending}
                    type="button"
                    onClick={() => {
                      updateQueuedTurnInScope(queuedScopeKey, queued, (current) => ({
                        ...current,
                        steerWhenReady: !current.steerWhenReady,
                      }));
                    }}
                  >
                    {queued.steerWhenReady ? "Queue instead" : "Steer when ready"}
                  </button>
                ) : null
              ) : queued.manualReleaseRequired && index === (
                queued.queueEntryId && !queued.reviewCommand
                  ? firstWaitingOwnerQueuedIndex
                  : firstWaitingQueuedIndex
              ) ? (
                <button
                  className="composer__secondary-action"
                  disabled={
                    props.disabled
                    || sending
                    || heldForQuota
                    || (Boolean(activeTurnId) && Boolean(queued.scheduledActionId))
                    || (!queued.queueEntryId && !queued.scheduledActionId)
                  }
                  type="button"
                  onClick={() => {
                    void releaseHeldQueuedTurn(queued, queuedScopeKey);
                  }}
                >
                  Retry
                </button>
              ) : queued.concurrencyWait?.canStartNow && queued.queueEntryId ? (
                <button
                  className="composer__secondary-action"
                  disabled={props.disabled || sending || Boolean(activeTurnId)}
                  type="button"
                  onClick={() => {
                    void releaseHeldQueuedTurn(queued, queuedScopeKey);
                  }}
                >
                  Start now
                </button>
              ) : queued.scheduledActionId && scheduledSendAt ? (
                <button
                  className="composer__secondary-action"
                  disabled={props.disabled || sending}
                  type="button"
                  onClick={() => {
                    sendQueuedTurnNow(queued);
                  }}
                >
                  Send now
                </button>
              ) : activeTurnId ? (
                supportsSteering && !queued.reviewCommand ? (
                  <button
                    className="composer__secondary-action"
                    disabled={
                      props.disabled || steering || queued.backendQueuePending
                    }
                    type="button"
                    onClick={() => {
                      void steerQueuedTurn(queued);
                    }}
                  >
                    {queued.steerDelivery ? "Steering…" : steering ? "Steering..." : "Steer"}
                  </button>
                ) : null
              ) : !backendOwned && !queued.waitingForScheduledActionId ? (
                <button
                  className="composer__secondary-action"
                  disabled={props.disabled || sending}
                  type="button"
                  onClick={() => {
                    void dismissFailedScheduledAction(queued);
                    sendQueuedTurnNow(queued);
                  }}
                >
                  Send now
                </button>
              ) : null}
              {canPauseQueuedTurn(queued, scheduleNow, ownerCanPauseQueuedTurns) ? (
                <QueuedRowIconButton
                  label="Pause"
                  onClick={() => {
                    setQueuedTurnPaused(queued, true);
                  }}
                >
                  <PauseIcon size={14} />
                </QueuedRowIconButton>
              ) : null}
              <QueuedRowIconButton
                label="Edit"
                disabled={queued.backendQueuePending}
                onClick={() => {
                  const editQueuedTurn = (editable = queued): void => {
                    acknowledgeQueuedFailure(queued);
                    removeQueuedTurnInScope(queuedScopeKey, queued);
                    // A Plan message comes back with Plan on, so sending it
                    // again keeps its mode.
                    if (editable.collaborationMode && supportsPlanMode) {
                      setPlanModeForScope(queuedScopeKey, true);
                    }
                    if (activeComposerScopeKeyRef.current !== queuedScopeKey) {
                      const currentDraft = draftStore.get(queuedScopeKey);
                      if (
                        currentDraft
                        && hasComposerDraftSnapshotContent(currentDraft)
                      ) {
                        draftStore.pushDraft(queuedScopeKey, currentDraft);
                      }
                      // The panel is another thread's now, and `/review` text
                      // cannot carry the step, so it waits as its own draft.
                      if (queued.reviewCommand?.continuation) {
                        draftStore.pushDraft(queuedScopeKey, {
                          draft: queued.reviewCommand.continuation,
                          imageAttachments: [], fileAttachments: [], skillTokens: [],
                        });
                      }
                      saveComposerDraftSnapshot(queuedScopeKey, {
                        draft: editable.text,
                        editorDocument: undefined,
                        imageAttachments: editable.imageAttachments,
                        fileAttachments: editable.fileAttachments,
                        skillTokens: [],
                      });
                      return;
                    }
                    const currentDraft = latestDraftSnapshotRef.current.snapshot;
                    if (hasComposerDraftSnapshotContent(currentDraft)) {
                      draftStore.pushDraft(queuedScopeKey, currentDraft);
                    }
                    setImageAttachments(editable.imageAttachments);
                    setFileAttachments(editable.fileAttachments);
                    setScheduledDraftSendAt(scheduledSendAt);
                    setScheduleArmed(true);
                    // `/review` text cannot say what follows the review.
                    if (queued.reviewCommand?.continuation) {
                      setReviewConfig(createReviewConfig({
                        directory: props.directory,
                        reviewCommand: queued.reviewCommand,
                        thread: props.thread,
                      }));
                      updateVisibleDraft("/review");
                      return;
                    }
                    setComposerDraftFromCanonical(editable.text);
                    requestAnimationFrame(() => inputRef.current?.focus());
                  };
                  // A scheduled review is an owner action, even when held
                  // behind a queue entry or shown as a failed local row.
                  const actionId = queued.scheduledActionId ?? queued.failedScheduledActionId;
                  if (actionId && queued.reviewCommand && reviewOwnerTarget?.scope === "remote") {
                    const cancel = props.desktopApi?.cancelScheduledThreadAction;
                    // An older owner can refuse dismissal of an already
                    // terminal failure. Still check for a changed step first.
                    const allowLocalEdit = queued.failedScheduledActionId && !queued.scheduledActionId
                      && !queued.reviewCommand.continuation && !reviewNextStepSupported;
                    if (!cancel) {
                      if (allowLocalEdit) return editQueuedTurn();
                      setSendError("Scheduled action cancellation is unavailable.");
                      return;
                    }
                    const expectedReviewContinuation = queued.reviewCommand.continuation ?? null;
                    void runQueuedRowAction(queued, async () => {
                      try {
                        const result = await cancel({ id: actionId, federationTarget: reviewOwnerTarget, expectedReviewContinuation });
                        if (result.reviewChanged) {
                          applyScheduledActionProjection(draftStore, result.action, reviewOwnerTarget);
                          setSendError("The review changed. Check it and edit again.");
                          return;
                        }
                        editQueuedTurn();
                      } catch (error) {
                        if (allowLocalEdit) return editQueuedTurn();
                        setSendError(error instanceof Error ? error.message : String(error));
                      }
                    });
                    return;
                  }
                  if (!backendOwned) {
                    void dismissFailedScheduledAction(queued);
                    editQueuedTurn();
                    return;
                  }
                  void runQueuedRowAction(queued, async () => {
                    let editable: QueuedTurnDraft;
                    let contentHash: string;
                    try {
                      const content = await readQueuedMessage(queued, true);
                      contentHash = content.contentHash;
                      editable = restoreQueuedMessage(queued, content);
                    } catch (error) {
                      setSendError(error instanceof Error ? error.message : String(error));
                      return;
                    }
                    const cancellation = await cancelServerManagedQueuedTurn(
                      queued,
                      queuedScopeKey,
                      contentHash,
                    );
                    if (cancellation !== "cancelled") {
                      return;
                    }
                    editQueuedTurn(editable);
                  });
                }}
              >
                <PencilIcon size={14} />
              </QueuedRowIconButton>
              <QueuedRowIconButton
                label="Delete"
                tone="danger"
                disabled={queued.backendQueuePending}
                onClick={() => {
                  if (!backendOwned) {
                    void dismissFailedScheduledAction(queued);
                    acknowledgeQueuedFailure(queued);
                    removeQueuedTurnAt(index);
                    return;
                  }
                  void runQueuedRowAction(queued, async () => {
                    const cancellation = await cancelServerManagedQueuedTurn(
                      queued,
                      queuedScopeKey,
                    );
                    if (cancellation === "cancelled") {
                      acknowledgeQueuedFailure(queued);
                      removeQueuedTurnInScope(queuedScopeKey, queued);
                    }
                  });
                }}
              >
                <TrashIcon size={14} />
              </QueuedRowIconButton>
              </>}
            >
              <span className="composer__queued-label" role="status">
                {queued.paused ? (
                  <QueuedRowPausedLabel />
                ) : queuedLabel ?? (
                  <QueuedRowPositionLabel
                    reorder={queuedReorder}
                    id={queued.id}
                    index={index}
                  />
                )}
              </span>
              {/* Ahead of the title, not after it: the row's actions cover the
                  end of the line on hover, and stay over it on scheduled,
                  held and failed rows. Only the title truncates under them. */}
              <QueuedImageAttachments
                attachments={queued.imageAttachments}
                onFallbackFocus={focusComposerInput}
              />
              <span
                className={[
                  "composer__queued-text",
                  queued.title ? "" : "composer__queued-text--raw",
                ].filter(Boolean).join(" ")}
              >
                {queued.title ?? <QueuedMessagePreview text={queuedRawPreview} />}
              </span>
            </QueuedMessageInspector>
          </div>
        );
      })}

      <ComposerDictationFeedback
        phase={dictation.phase}
        provider={dictation.provider ?? props.dictationProvider}
        text={dictation.text}
        error={dictation.error}
        onLevel={dictation.onLevel}
        held={dictation.held === undefined ? undefined : {
          text: dictation.held,
          // The input is read-only for the same states, and the review form
          // replaces it.
          canAddToDraft: !preparingSend && !forking && !isReviewComposerOpen,
          onAddToDraft: dictation.addToDraft,
          onDiscard: dictation.discardTranscript,
          desktopApi: props.desktopApi,
        }}
      />

      {tokenMiserConsentCard}

      {/* Last in the band, nearest the input it describes. Hidden once the
          launchpad is submitted: the starting thread is no longer a draft
          to detach. */}
      {subthreadParentTitle && !launchpadSubmitting && !props.launchpadComposerScopeKey ? (
        <SubthreadSourceRow
          parentTitle={subthreadParentTitle}
          onSelectParent={props.onSelectLaunchpadParent
            ? () => props.onSelectLaunchpadParent?.(props.launchpad!)
            : undefined}
          onDetach={props.onDetachLaunchpadParent
            ? () => {
                props.onDetachLaunchpadParent?.(props.launchpad!.directoryKey);
                requestAnimationFrame(() => inputRef.current?.focus());
              }
            : undefined}
        />
      ) : null}
      </div>
    );
  }

  function renderComposerAttachments(): ReactNode {
    return (
      hasVisibleAttachments ? (
        <div
          className="composer__attachments"
          role="group"
          aria-label={
            visibleFileAttachments.length > 0 || pdfPreviewReferences.length > 0
              ? "Attachments"
              : "Pasted images"
          }
        >
          {imageAttachments.map((attachment, index) => {
            const dimensions = formatImageDimensions(
              attachment.width,
              attachment.height,
            );
            return (
              <div className="composer__attachment" key={attachment.id}>
                <div className="composer__attachment-thumb">
                  <button
                    aria-label={`Expand ${attachment.name}`}
                    className="composer__attachment-open"
                    type="button"
                    onClick={() => {
                      setExpandedStripItemKey(imageStripItemKey(attachment));
                    }}
                  >
                    <img
                      className="composer__attachment-preview"
                      src={transcriptImagePreviewUrl(attachment.url)}
                      alt={formatPastedImageAlt(attachment, index)}
                    />
                  </button>
                  <button
                    aria-label={`Remove ${attachment.name}`}
                    className="composer__attachment-remove"
                    type="button"
                    onClick={() => {
                      removeImageAttachment(attachment.id);
                    }}
                  >
                    <CloseIcon size={12} aria-hidden="true" />
                  </button>
                </div>
                <div className="composer__attachment-chips">
                  <span className="composer__attachment-chip">
                    {formatBytes(attachment.size)}
                  </span>
                  {dimensions ? (
                    <span className="composer__attachment-chip">{dimensions}</span>
                  ) : null}
                </div>
              </div>
            );
          })}
          {pdfPreviewReferences.map((reference) => {
            const previewState = composerPdfPreviewStates.get(reference.path);
            const preview =
              previewState?.status === "ready" ? previewState.preview : undefined;
            const previewActionLabel =
              previewState?.status === "error" ? "Retry preview" : "Preview";
            return (
              <div
                className="composer__attachment"
                key={reference.path}
              >
                <div className="composer__attachment-thumb">
                  {preview ? (
                    <button
                      aria-label={`Expand PDF preview for ${reference.label}`}
                      className="composer__attachment-open"
                      type="button"
                      onClick={() => {
                        setExpandedStripItemKey(pdfStripItemKey(reference.path));
                      }}
                    >
                      <img
                        className="composer__attachment-preview composer__attachment-preview--pdf"
                        src={preview.dataUrl}
                        alt={`Page 1 preview of ${reference.label}`}
                      />
                    </button>
                  ) : (
                    <div
                      aria-live="polite"
                      className={[
                        "composer__pdf-preview-placeholder",
                        previewState?.status !== "loading" ? "has-action" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      role="status"
                    >
                      {previewState?.status === "loading" ? (
                        <PendingSpinner pairing="paired" size="lg" />
                      ) : (
                        <FileCodeIcon size={22} aria-hidden="true" />
                      )}
                      <span className="composer__pdf-preview-placeholder-label">
                        {previewState?.status === "loading"
                          ? "Loading preview"
                          : previewState?.status === "error"
                            ? previewState.message
                            : "PDF"}
                      </span>
                      {previewState?.status !== "loading" ? (
                        <button
                          className="composer__pdf-preview-action"
                          type="button"
                          onClick={() => {
                            void requestComposerPdfPreview(reference.path);
                          }}
                        >
                          {previewActionLabel}
                        </button>
                      ) : null}
                    </div>
                  )}
                  {reference.attachmentId ? (
                    <button
                      aria-label={`Remove ${reference.label}`}
                      className="composer__attachment-remove"
                      type="button"
                      onClick={() => {
                        removeFileAttachment(reference.attachmentId!);
                      }}
                    >
                      <CloseIcon size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
                <div className="composer__attachment-chips">
                  {preview ? (
                    <>
                      <span className="composer__attachment-chip">
                        Page 1 of {preview.pageCount}
                      </span>
                      <span className="composer__attachment-chip">
                        {formatImageDimensions(preview.width, preview.height)}
                      </span>
                    </>
                  ) : (
                    <span className="composer__attachment-chip">PDF</span>
                  )}
                </div>
                <AttachmentTooltip
                  className="composer__pdf-preview-label"
                  path={reference.path}
                >
                  {reference.label}
                </AttachmentTooltip>
              </div>
            );
          })}
          {visibleFileAttachments.map((attachment) => (
            <AttachmentTooltip
              className="composer__file-attachment"
              machineLabel={
                filesystemFederationTarget ? remoteUploadTargetLabel : undefined
              }
              path={attachment.path}
              key={attachment.id}
            >
              <FileCodeIcon size={13} aria-hidden="true" />
              <span className="composer__file-attachment-label">
                {attachment.label}
                {(props.launchpad?.backend ?? props.thread?.source) === "codex" && codexAudioAttachmentLabel(
                  attachment.label, attachment.originalInput?.mimeType, selectedModelOption?.supportsAudio,
                )}
              </span>
              <button
                aria-label={`Remove ${attachment.label}`}
                className="composer__file-attachment-remove"
                type="button"
                onClick={() => {
                  removeFileAttachment(attachment.id);
                }}
              >
                <CloseIcon size={12} aria-hidden="true" />
              </button>
            </AttachmentTooltip>
          ))}
          {remoteFileUploads.uploads.map((upload) => (
            <RemoteFileUploadPill
              key={upload.id}
              targetLabel={remoteUploadTargetLabel}
              upload={upload}
              onRemove={() => {
                remoteFileUploads.remove(upload.id);
              }}
              onRetry={() => {
                remoteFileUploads.retry(upload.id);
              }}
            />
          ))}
        </div>
      ) : null
    );
  }

  /** "#1, #2 and #3", in the order the pull requests are reviewed. */
  function joinReviewPullRequestNumbers(urls: readonly string[]): string {
    const names = urls.map((url) => {
      const pr = selectedReviewPullRequests.find((candidate) => candidate.url === url);
      return pr ? `#${pr.number}` : url;
    });
    return names.length > 1
      ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`
      : names.join("");
  }

  /** What checking several pull requests will do, under the list. */
  function reviewPullRequestSetNote(): string {
    const together = reviewPullRequestsTogether;
    const urls = orderSelectedReviewPullRequestUrls(
      selectedReviewPullRequests.map((pr) => pr.url),
      together,
    );
    const names = joinReviewPullRequestNumbers(urls);
    if (claudeCodeReviewMode) {
      return together
        ? `Claude reads ${names} together when the review starts, and reports one set of findings.`
        : `${urls.length} reviews run one after another, ${names}. Claude reads each pull request when its own review starts.`;
    }
    if (together) {
      const stacked = orderPullRequestSet(selectedReviewPullRequests, (pr) => pr).stacked;
      return `One reviewer reads ${names} together${stacked ? ", bottom of the stack first" : ""}. Each is pinned to its own published head. The findings land as one review.`;
    }
    return `${selectedReviewPullRequests.length} reviews, one per pull request, run one after another in this order. Each is pinned to its published head when you start.`;
  }

  function renderReviewPullRequestModeChoice(): ReactNode {
    if (!reviewPullRequestBatch || !reviewPullRequestsMultiple || !reviewPullRequestSetSupported) {
      return null;
    }
    const stacked = orderPullRequestSet(selectedReviewPullRequests, (pr) => pr).stacked;
    const togetherUnavailableReason = selectedReviewPullRequests.length > PULL_REQUEST_SET_MAX
      ? `A combined review takes at most ${PULL_REQUEST_SET_MAX} pull requests.`
      : !claudeCodeReviewMode && reviewRunModeDecision.subagentDisabled
        ? "No reviewer here can run a PwrAgent Sub Agent review."
        : undefined;
    return (
      <ReviewPullRequestModeChoice
        count={selectedReviewPullRequests.length}
        together={reviewPullRequestsTogether}
        togetherDescription={claudeCodeReviewMode
          ? "One /code-review names every pull request"
          : stacked
            ? "Reviewed bottom first, because they form a stack"
            : "One reviewer reads every diff together"}
        {...(togetherUnavailableReason ? { togetherUnavailableReason } : {})}
        onChange={(together) => {
          setReviewConfig((current) => current ? { ...current, pullRequestsTogether: together } : current);
          setSendError(undefined);
        }}
      />
    );
  }

  /** Claude Code's Branch or Path target takes one line of text. */
  function renderClaudeCodeReviewTargetField(): ReactNode {
    const target = reviewConfig?.target;
    if (!claudeCodeReviewMode || (target !== "branch" && target !== "path")) return null;
    const branch = target === "branch";
    return (
      <label className="composer__review-field">
        <span>{branch ? "Branch" : "File or folder"}</span>
        <input
          aria-label={branch ? "Branch to review" : "File or folder to review"}
          className="composer__review-input"
          placeholder={branch ? "feature/my-branch" : "src/review"}
          spellCheck={false}
          value={(branch ? reviewConfig?.codeReviewBranch : reviewConfig?.codeReviewPath) ?? ""}
          onChange={(event) => {
            const value = event.target.value;
            setReviewConfig((current) => current
              ? { ...current, ...(branch ? { codeReviewBranch: value } : { codeReviewPath: value }) }
              : current);
            setSendError(undefined);
          }}
        />
      </label>
    );
  }

  /** The exact text a Claude Code review sends, so the panel and the transcript agree. */
  function renderClaudeCodeReviewCommandPreview(): ReactNode {
    if (!claudeCodeReviewMode || !reviewConfig) return null;
    const urls = orderSelectedReviewPullRequestUrls(
      selectedReviewPullRequests.map((pr) => pr.url),
      reviewPullRequestsTogether,
    );
    const configured = buildConfiguredReviewCommand(reviewConfig.target === "pullRequest"
      ? { ...reviewConfig, pullRequestUrls: urls, pullRequestsTogether: urls.length > 1 }
      : reviewConfig);
    const preview = claudeCodeReviewCommands({
      target: configured?.target,
      separately: reviewPullRequestBatch && !reviewPullRequestsTogether,
      level: claudeCodeReviewLevel,
      repository: reviewCodeReviewRepository,
      // As the submission decides: a batch never auto-fixes.
      fix: reviewAutoFixSupported && reviewAutoFixChecked && !reviewPullRequestBatch,
    });
    return <ClaudeCodeReviewCommandPreview commands={preview.commands} problem={preview.problem} />;
  }

  function changeReviewRunMode(runMode: ReviewRunMode): void {
    setReviewConfig((current) => ({
      ...(current ?? createReviewConfig({
        directory: props.directory,
        thread: props.thread,
      })),
      runMode,
      runModeChosen: true,
      // Claude Code reviews its own thread; a picked reviewer would override it.
      ...(runMode === "claude-code-review" ? { reviewer: undefined } : {}),
    }));
    setSendError(undefined);
  }

  function renderComposerReviewConfig(): ReactNode {
    const selectedReviewTargetOption =
      reviewTargetOptions[selectedReviewOptionIndex] ?? reviewTargetOptions[0];
    return (
      <fieldset
        ref={reviewConfigRef}
        className="composer__review-config"
        aria-label="Review target"
        onKeyDown={handleReviewConfigKeyDown}
      >
        <legend>Review target</legend>
        <div className="composer__review-body">
          {reviewConfig?.reviewTodo && reviewConfig.reviewTodoTitle ? (
          <p className="composer__review-origin">
            <span className="composer__review-origin-label">From to-do</span>
            <span className="composer__review-origin-title">{reviewConfig.reviewTodoTitle}</span>
          </p>
        ) : null}
        {reviewWorkspaceSelectionRequired ? (
          <label className="composer__review-field">
            <span>Project</span>
            <select
              aria-label="Review project"
              className="composer__review-input"
              value={reviewConfig?.workspaceCwd ?? ""}
              onChange={(event) => {
                const workspaceCwd = event.target.value;
                setReviewConfig((current) => {
                  const next = withReviewWorkspace(
                    current
                      ?? createReviewConfig({
                        directory: props.directory,
                        thread: props.thread,
                      }),
                    workspaceCwd,
                  );
                  // The PR list follows the project, so only a PR this
                  // project can also review stays chosen. On the PR
                  // target, a project's sole open PR is the obvious choice,
                  // as it is when the target is chosen.
                  const projectOptions = reviewPullRequestOptionsForWorkspace(workspaceCwd);
                  const keptUrls = (next.pullRequestUrls ?? []).filter((url) =>
                    projectOptions.some((option) => option.pr.url === url)
                  );
                  const defaultPr = soleOpenReviewPullRequest(projectOptions.map((option) => option.pr))
                    ?? (projectOptions.length === 1 ? projectOptions[0]?.pr : undefined);
                  return {
                    ...next,
                    pullRequestUrls: keptUrls.length > 0
                      ? keptUrls
                      : next.target === "pullRequest" && defaultPr
                        ? [defaultPr.url]
                        : undefined,
                  };
                });
                setSendError(undefined);
              }}
            >
              <option value="" disabled>
                Choose project
              </option>
              {reviewWorkspaceOptions.map((option) => (
                <option key={option.key} value={option.cwd}>
                  {option.label} - {option.path}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <div
          className={`composer__review-options${
            reviewTargetOptions.length > 4
              ? " composer__review-options--with-pull-request"
              : ""
          }`}
        >
          {reviewTargetOptions.map((option, index) => (
            <button
              key={option.target}
              ref={(element) => {
                reviewOptionRefs.current[index] = element;
              }}
              type="button"
              data-review-target={option.target}
              aria-pressed={reviewConfig?.target === option.target}
              data-composer-focus-home={reviewConfig?.target === option.target ? "" : undefined}
              className={`composer__review-option${reviewConfig?.target === option.target ? " is-active" : ""}`}
              tabIndex={reviewConfig?.target === option.target ? 0 : -1}
              onClick={() => {
                selectReviewTarget(option.target, {
                  focusDetail:
                    option.target === "commit" || option.target === "custom",
                });
              }}
              onKeyDown={(event) => handleReviewOptionKeyDown(event, index)}
            >
              <span>{option.label}</span>
              <small>{option.description}</small>
            </button>
          ))}
        </div>
        {selectedReviewTargetOption ? (
          <p aria-hidden="true" className="composer__review-option-summary">
            {selectedReviewTargetOption.description}
          </p>
        ) : null}

        {reviewPullRequestState.unavailableReason ? (
          <p className="composer__review-note">
            {reviewPullRequestState.unavailableReason}
          </p>
        ) : null}

        {reviewConfig?.target === "pullRequest" ? (
          <div className="composer__review-field">
            <span>{reviewPullRequestsMultiple ? "Pull requests" : "Pull request"}</span>
            {reviewPullRequests.length > 0 ? (
              <ReviewPullRequestPicker
                prs={reviewPullRequests}
                selectedUrls={reviewConfig.pullRequestUrls ?? []}
                multiple={reviewPullRequestsMultiple}
                repositoryLabel={reviewPullRequestRepositoryLabel}
                firstInputRef={reviewPullRequestInputRef}
                onChange={(urls) => {
                  setReviewConfig((current) => current
                    ? urls.length > 0
                      ? selectReviewPullRequests(current, urls)
                      : { ...current, pullRequestUrls: undefined }
                    : current);
                  setSendError(undefined);
                }}
              />
            ) : null}
            {renderReviewPullRequestModeChoice()}
            {reviewPullRequestBatch ? (
              <small className="composer__review-divergence">
                {reviewPullRequestSetNote()}
              </small>
            ) : null}
            {selectedReviewPullRequest ? (
              <small>
                {`${selectedReviewPullRequest.headRefName ?? "Unknown branch"} → ${selectedReviewPullRequest.baseRefName ?? "unknown base"}`}
                {selectedReviewPullRequest.headSha
                  ? ` at ${selectedReviewPullRequest.headSha.slice(0, 7)}`
                  : ""}
                {claudeCodeReviewMode
                  ? ". Claude reads this pull request when the review starts."
                  : ". Refreshed and pinned to the published head when you start the review."}
              </small>
            ) : reviewPullRequestBatch ? null : reviewPullRequests.length > 0 ? (
              <small>
                {reviewPullRequestsMultiple
                  ? "Choose one or more attached pull requests to review."
                  : "Choose which attached pull request to review."}
              </small>
            ) : (
              <small>No attached pull request belongs to this project.</small>
            )}
            {selectedReviewPullRequestSync?.otherBranch ? (
              <small className="composer__review-divergence">
                {`This checkout is on ${selectedReviewPullRequestSync.otherBranch}, not the pull request's ${selectedReviewPullRequest?.headRefName ?? "branch"}, so reviewing the pull request skips it. Base branch reviews what is here.`}
              </small>
            ) : selectedReviewPullRequestSync?.differences.length ? (
              <small className="composer__review-divergence">
                {`Reviewing the pull request skips this checkout's ${formatReviewDivergence(selectedReviewPullRequestSync.differences)}. Base branch reviews what is here.`}
              </small>
            ) : selectedReviewPullRequestSync?.matches ? (
              <small>
                This checkout is clean and sits on this pull request&apos;s
                head, so a local review would cover the same commits.
              </small>
            ) : null}
            {reviewPullRequestWorkspaceNote ? (
              <small className="composer__review-workspace-note">
                {reviewPullRequestWorkspaceNote}
              </small>
            ) : null}
          </div>
        ) : null}

        {renderClaudeCodeReviewTargetField()}

        {reviewConfig?.target === "baseBranch" ? (
          <div className="composer__review-field">
            <span>Base branch</span>
            <ReviewBranchPicker
              ariaLabel="Base branch"
              options={reviewBranchPickerOptions}
              portal
              portalContainerRef={reviewConfigRef}
              value={reviewConfig.branch}
              onChange={(branch) => {
                setReviewConfig((current) => ({
                  ...(current ??
                    createReviewConfig({
                      directory: props.directory,
                      thread: props.thread,
                    })),
                  branch,
                  branchSource: "user",
                  target: "baseBranch",
                }));
                setSendError(undefined);
              }}
            />
          </div>
        ) : null}

        {reviewConfig?.target === "commit" ? (
          <div className="composer__review-field">
            <ReviewCommitPicker
              inputRef={reviewCommitInputRef}
              options={reviewCommitOptions}
              portal
              portalContainerRef={reviewConfigRef}
              value={reviewConfig.commit}
              onChange={(commit) => {
                setReviewConfig((current) => ({
                  ...(current ??
                    createReviewConfig({
                      directory: props.directory,
                      thread: props.thread,
                    })),
                  commit,
                  target: "commit",
                }));
                setSendError(undefined);
              }}
            />
          </div>
        ) : null}

        {reviewConfig?.target === "custom" ? (
          <label className="composer__review-field">
            <span>Instructions</span>
            <textarea
              className="composer__review-input composer__review-input--textarea"
              ref={reviewCustomTextareaRef}
              value={reviewConfig.customInstructions}
              onChange={(event) => {
                setReviewConfig((current) => ({
                  ...(current ??
                    createReviewConfig({
                      directory: props.directory,
                      thread: props.thread,
                    })),
                  customInstructions: event.target.value,
                  target: "custom",
                }));
                setSendError(undefined);
              }}
            />
          </label>
        ) : null}
        </div>

        {props.thread ? (
          <div className="composer__review-field composer__review-reviewer">
            <span>Reviewer</span>
            <div className="composer__review-reviewer-chips">
              {reviewerOverridesSupported && !claudeCodeReviewMode ? (
                <ModelSettingsPicker key={composerScopeKey} {...buildReviewerModelSettingsPicker()} />
              ) : null}
              {claudeCodeReviewMode ? (
                <ClaudeCodeReviewEffort
                  value={claudeCodeReviewLevel}
                  onChange={(codeReviewLevel) => {
                    setReviewConfig((current) => current ? { ...current, codeReviewLevel } : current);
                  }}
                />
              ) : null}
              {reviewerOverridesSupported || claudeCodeReviewMode ? (
                <span
                  aria-hidden="true"
                  className="composer__review-reviewer-rule"
                />
              ) : null}
              <ReviewLocationDropdown
                decision={reviewRunModeDecision}
                onChange={changeReviewRunMode}
              />
            </div>
            {renderClaudeCodeReviewCommandPreview()}
          </div>
        ) : null}

        <div className="composer__review-actions">
          {reviewAutoFixSupported ? (
            <ReviewAutoFixSwitch
              checked={reviewAutoFixChecked && !reviewPullRequestBatch}
              disabled={reviewPullRequestBatch}
              onToggle={() => {
                setReviewConfig((current) => {
                  const base = current ?? createReviewConfig({
                    directory: props.directory,
                    thread: props.thread,
                  });
                  return { ...base, waitAfterReview: !reviewWaitsAfter(base) };
                });
              }}
            />
          ) : null}
          {reviewNextStepSupported || reviewStepBlocked ? (
            <ReviewNextStepField
              value={reviewConfig?.nextStep ?? ""}
              autoFix={reviewAutoFixSupported && reviewAutoFixChecked && !reviewPullRequestBatch}
              disabled={reviewSeparateBatch && !reviewStepBlocked}
              suggestPullRequest={reviewConfig?.target !== "pullRequest" && suggestsPullRequest(props.thread?.prs)}
              onChange={(nextStep) => {
                if (!reviewNextStepSupported && reviewStepBlocked && !nextStep.trim()) {
                  const panel = reviewConfigRef.current;
                  requestAnimationFrame(() => (panel?.querySelector<HTMLButtonElement>(".composer__primary-action:not(:disabled)")
                    ?? panel?.querySelector<HTMLButtonElement>("[data-review-dismiss]"))?.focus());
                }
                setReviewConfig((current) => ({
                  ...(current ?? createReviewConfig({ directory: props.directory, thread: props.thread })),
                  nextStep,
                }));
              }}
              onSubmit={() => {
                if (!reviewStartDisabled) void submitConfiguredReviewComposer();
              }}
            />
          ) : null}
          <div className="composer__review-action-buttons">
            <button
              type="button"
              className="composer__secondary-action"
              data-review-dismiss
              onClick={exitReviewComposer}
            >
              Cancel
            </button>
            <button
              ref={reviewStartButtonRef}
              type="button"
              className="composer__primary-action"
              disabled={reviewStartDisabled}
              onClick={() => {
                void submitConfiguredReviewComposer();
              }}
            >
              {futureScheduledDraftSendAt
                ? `Send in ${formatScheduledSendCountdown(
                    futureScheduledDraftSendAt,
                    scheduleNow,
                  )}`
                : reviewStartLabel}
            </button>
          </div>
        </div>
        {reviewStepError ? <p role="alert" className="composer__review-note">{reviewStepError}</p> : null}
        {reviewAutoFixSupported && reviewPullRequestBatch ? (
          <p className="composer__review-note">
            {reviewPullRequestsTogether
              ? "Auto-fix is off for a combined review: its findings belong to different branches, and this checkout is on at most one of them."
              : reviewNextStepSupported
                ? "Auto-fix and the next step are off while several pull requests are selected: fixes land in this one checkout, which is on at most one of their branches."
                : "Auto-fix is off while several pull requests are selected: fixes land in this one checkout, which is on at most one of their branches."}
          </p>
        ) : null}
        {reviewNextStepSupported
          && reviewConfig?.nextStep?.trim()
          && !reviewSeparateBatch
          && (!reviewAutoFixSupported || !reviewAutoFixChecked || reviewPullRequestBatch) ? (
            <p aria-hidden="true" className="composer__review-note">{REVIEW_NEXT_STEP_OPEN_FINDINGS}</p>
          ) : null}
        {reviewAutoFixSupported
          && reviewAutoFixChecked
          && !reviewPullRequestBatch
          && !claudeCodeReviewMode
          && reviewerSelection.backend
          && reviewerSelection.backend !== props.thread?.source ? (
            <p className="composer__review-note">
              The fix runs on this thread&apos;s agent, not the reviewer.
            </p>
          ) : null}
      </fieldset>
    );
  }

  function renderComposerAutocomplete(): ReactNode {
    return (
      autocompleteKind === "skills" ? (
        <div
          className={`composer__autocomplete composer__autocomplete--skills composer__autocomplete--${autocompleteLayout.placement}`}
          ref={autocompleteListRef}
          style={{ maxHeight: autocompleteLayout.maxHeight }}
        >
          {props.onEnsureSkillsLoaded ? (
            <SkillPickerHeader
              loading={props.skillLoading}
              onDismiss={() => dismissAutocomplete(true)}
              onRefresh={() => props.onEnsureSkillsLoaded?.({ force: true })}
            />
          ) : null}
          {filteredSkills.length === 0 ? (
            <p className="composer__skill-picker-empty" role="status">
              {props.skillLoading ? "Loading skills…" : hiddenMatchingSkills.length
                ? `No usable skills match. ${hiddenMatchingSkills.length} are hidden by ${profileName}.`
                : props.launchpad?.backend === "acp:grok"
                  ? "No matching skills. Grok lists repository skills in trusted workspaces. It can ask for trust when you start the thread."
                  : props.skillError && props.onEnsureSkillsLoaded ? SKILLS_UNAVAILABLE : "No matching skills."}
            </p>
          ) : null}
          <div
            className="composer__skill-picker-options"
            role="listbox"
            aria-label="Skills"
            id={skillListboxId}
            aria-busy={props.skillLoading}
          >
            {filteredSkills.map((skill, index) => (
              <button
                key={skill.path ?? skill.name}
                id={`${skillListboxId}-option-${index}`}
                ref={(node) => {
                  autocompleteOptionRefs.current[index] = node;
                }}
                aria-describedby={skillOriginCard.describedBy(skill)}
                aria-selected={index === activeSkillIndex}
                className={`composer__autocomplete-option${index === activeSkillIndex ? " is-active" : ""}`}
                role="option"
                tabIndex={index === activeSkillIndex ? 0 : -1}
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  applySkill(skill);
                }}
                onClick={() => {
                  applySkill(skill);
                }}
                onFocus={() => {
                  setActiveSkillIndex(index);
                }}
                onKeyDown={handleAutocompleteKeyDown}
              >
                <span className="composer__autocomplete-title">
                  <HighlightedAutocompleteLabel
                    label={`$${skill.name}`}
                    query={trigger?.query ? `$${trigger.query}` : "$"}
                  />
                  {skill.origin ? (
                    <SkillOriginChip
                      origin={skill.origin}
                      {...skillOriginCard.chipHandlers(skill)}
                    />
                  ) : null}
                </span>
                <span className="composer__autocomplete-meta">
                  {skill.shortDescription || skill.description || skill.path}
                </span>
              </button>
            ))}
            {hiddenMatchingSkills.length ? (
              <div role="group" aria-label={`Hidden by ${profileName}`}>
                <p className="composer__skill-picker-empty">Hidden by {profileName}</p>
                {hiddenMatchingSkills.map((skill) => (
                  <div
                    key={skill.path ?? skill.name}
                    className="composer__autocomplete-option composer__autocomplete-option--hidden"
                    role="option"
                    aria-disabled="true"
                    aria-selected="false"
                  >
                    <span className="composer__autocomplete-title">${skill.name}</span>
                    <span className="composer__autocomplete-meta">Hidden on this thread by the {profileName} profile</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : autocompleteKind === "slash" ? (
        <div
          className={`composer__autocomplete composer__autocomplete--slash composer__autocomplete--${autocompleteLayout.placement}`}
          ref={autocompleteListRef}
          style={{ maxHeight: autocompleteLayout.maxHeight }}
        >
          <SlashPickerTabs
            activeTab={slashPicker.tab}
            counts={slashPicker.counts}
            listboxId={slashListboxId}
            onChoose={(tab) => {
              slashPicker.setChosenTab(tab);
              setSelectedSlashId(undefined);
            }}
          />
          {filteredSlashCommands.length === 0 ? <SlashPickerEmptyTab tab={slashPicker.tab} /> : null}
          <div
            className="composer__skill-picker-options"
            role="listbox"
            aria-label={SLASH_PICKER_LISTBOX_LABELS[slashPicker.tab]}
            id={slashListboxId}
          >
            {filteredSlashCommands.map((command, index) => (
              <button
                key={command.id}
                id={`${slashListboxId}-option-${index}`}
                ref={(node) => {
                  autocompleteOptionRefs.current[index] = node;
                }}
                aria-describedby={command.skill ? skillOriginCard.describedBy(command.skill) : undefined}
                aria-keyshortcuts={command.skill ? "Shift+F10" : undefined}
                aria-selected={index === activeSlashIndex}
                className={`composer__autocomplete-option${index === activeSlashIndex ? " is-active" : ""}`}
                role="option"
                tabIndex={index === activeSlashIndex ? 0 : -1}
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  applySlashCommand(command);
                }}
                onClick={() => {
                  applySlashCommand(command);
                }}
                onFocus={() => {
                  setSelectedSlashId(command.id);
                }}
                onKeyDown={handleAutocompleteKeyDown}
              >
                <span className="composer__autocomplete-title">
                  <HighlightedAutocompleteLabel
                    label={command.label}
                    query={slashTrigger ? `/${slashTrigger.query}` : "/"}
                  />
                  {command.argumentHint ? (
                    <span className="composer__autocomplete-argument-hint">
                      {command.argumentHint}
                    </span>
                  ) : null}
                  {command.skill?.origin ? (
                    <SkillOriginChip
                      origin={command.skill.origin}
                      {...skillOriginCard.chipHandlers(command.skill)}
                    />
                  ) : (
                    <span
                      className={`composer__autocomplete-source composer__autocomplete-source--${command.source}`}
                    >
                      {command.sourceLabel}
                    </span>
                  )}
                </span>
                <span className="composer__autocomplete-meta">
                  {command.description}
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : autocompleteKind === "directories" ? (
        <div
          className={`composer__autocomplete composer__autocomplete--directories composer__autocomplete--${autocompleteLayout.placement}`}
          ref={autocompleteListRef}
          style={{ maxHeight: autocompleteLayout.maxHeight }}
        >
          <div
            aria-label="Projects and instances"
            id={directoryRefListboxId}
            role="listbox"
          >
            {filteredDirectoryRefs.map((directory, index) => (
              <button
                key={directory.key}
                id={`${directoryRefListboxId}-option-${index}`}
                ref={(node) => {
                  autocompleteOptionRefs.current[index] = node;
                }}
                aria-selected={index === activeDirectoryRefIndex}
                className={`composer__autocomplete-option${directory.kind === "instance" ? " composer__autocomplete-option--instance" : ""}${index === activeDirectoryRefIndex ? " is-active" : ""}`}
                role="option"
                tabIndex={index === activeDirectoryRefIndex ? 0 : -1}
                title={directory.kind === "instance"
                  ? `${directory.label} · ${directory.status}`
                  : undefined}
                type="button"
                onMouseDown={(event) => {
                  event.preventDefault();
                  applyDirectoryReference(directory);
                }}
                onClick={() => {
                  applyDirectoryReference(directory);
                }}
                onFocus={() => {
                  setActiveDirectoryRefIndex(index);
                }}
                onKeyDown={handleAutocompleteKeyDown}
              >
                <span className="composer__autocomplete-title">
                  {directory.kind === "instance" ? (
                    directory.icon
                      ? <CelestialIcon icon={directory.icon} size={13} />
                      : <InstanceGlyph instanceId={directory.instanceId} size={13} />
                  ) : <FolderIcon size={13} aria-hidden="true" />}
                  <HighlightedAutocompleteLabel
                    label={directory.kind === "instance"
                      ? directory.shortLabel ?? directory.label
                      : formatDirectoryDisplayLabel(directory) ?? directory.label}
                    query={directoryRefTrigger?.query ?? ""}
                  />
                  {directory.kind !== "instance" && directoryRefHints.has(directory.key) ? (
                    <>
                      {" "}
                      <span className="directory-label-hint">
                        {directoryRefHints.get(directory.key)}
                      </span>
                    </>
                  ) : null}
                </span>
                <span className="composer__autocomplete-meta">
                  {directory.kind === "instance"
                    ? `Federation · ${directory.status}`
                    : buildDirectoryReferenceInsertText(directory)}
                </span>
              </button>
            ))}
          </div>
          {props.onPickDirectoryForReference ||
          props.desktopApi?.pickFileFromDisk ? (
            <div
              className="composer__autocomplete-separator"
              role="separator"
            />
          ) : null}
          {props.onPickDirectoryForReference ? (
            <button
              className="composer__autocomplete-option composer__autocomplete-option--action"
              data-tooltip={
                filesystemFederationTarget
                  ? REMOTE_NATIVE_PICKER_TOOLTIP
                  : undefined
              }
              disabled={Boolean(filesystemFederationTarget)}
              title={
                filesystemFederationTarget
                  ? REMOTE_NATIVE_PICKER_TOOLTIP
                  : undefined
              }
              type="button"
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                void applyPickedDirectoryReference();
              }}
            >
              <span className="composer__autocomplete-title">
                + Add directory…
              </span>
            </button>
          ) : null}
          {props.desktopApi?.pickFileFromDisk ? (
            <button
              className="composer__autocomplete-option composer__autocomplete-option--action"
              data-tooltip={nativeFilePickerBlockedReason}
              disabled={nativeFilePickerBlockedReason !== undefined}
              title={nativeFilePickerBlockedReason}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault();
              }}
              onClick={() => {
                void applyPickedFileReferences();
              }}
            >
              <span className="composer__autocomplete-title">
                + Add file…
              </span>
            </button>
          ) : null}
        </div>
      ) : autocompleteKind === "emoji" ? (
        <EmojiAutocompleteList
          activeIndex={emojiAutocomplete.activeIndex}
          listboxId={emojiAutocomplete.listboxId}
          listRef={autocompleteListRef}
          maxHeight={autocompleteLayout.maxHeight}
          onKeyDown={handleAutocompleteKeyDown}
          onSelect={(entry) => applyEmojiShortcode(entry.emoji)}
          onSetActiveIndex={emojiAutocomplete.setActiveIndex}
          optionRefs={autocompleteOptionRefs}
          options={emojiAutocomplete.options}
          placement={autocompleteLayout.placement}
          query={emojiAutocomplete.trigger?.query ?? ""}
        />
      ) : autocompleteKind === "hash-references" ? (
        <div
          className={`composer__autocomplete composer__autocomplete--hash-references composer__autocomplete--${autocompleteLayout.placement}`}
          ref={autocompleteListRef}
          style={{ maxHeight: autocompleteLayout.maxHeight }}
        >
          {hasSeenHashPullRequests ? (
            <HashReferencePickerHeader
              numericOrder={hashNumericOrder}
              onChangeNumericOrder={setHashNumericOrder}
              onDismiss={() => dismissAutocomplete(true)}
            />
          ) : null}
          <div
            className="composer__skill-picker-options"
            role="listbox"
            aria-label="Threads and pull requests"
            id={hashReferenceListboxId}
          >
          {filteredHashReferenceOptions.map((option, index) => {
            const key = hashReferenceOptionKeys[index];
            const showRemoteDivider =
              isHashReferencePeerSearchOption(option)
              && !isHashReferencePeerSearchOption(filteredHashReferenceOptions[index - 1]);
            if (option.kind === "thread") {
              const thread = option.thread;
              const threadLabel = formatHashReferenceThreadLabel(thread);
              const threadTitle = formatHashReferenceThreadTooltip(thread);
              const threadMeta = describeHashReferenceThread(
                thread,
                hashReferenceTrigger?.query ?? "",
              );
              return (
                <Fragment key={key}>
                  {showRemoteDivider ? (
                    <div
                      aria-hidden="true"
                      className="composer__autocomplete-section-divider"
                      role="presentation"
                    >
                      Other instances
                    </div>
                  ) : null}
                  <button
                    id={`${hashReferenceListboxId}-option-${index}`}
                    ref={(node) => {
                      autocompleteOptionRefs.current[index] = node;
                    }}
                    aria-selected={index === activeHashReferenceIndex}
                    className={`composer__autocomplete-option${index === activeHashReferenceIndex ? " is-active" : ""}`}
                    role="option"
                    tabIndex={index === activeHashReferenceIndex ? 0 : -1}
                    type="button"
                    onMouseDown={(event) => {
                      event.preventDefault();
                      applyHashReference((tokenIndex) =>
                        createComposerThreadToken(
                          resolveThreadSummaryReference(thread),
                          tokenIndex,
                        ),
                      );
                    }}
                    onClick={() => {
                      applyHashReference((tokenIndex) =>
                        createComposerThreadToken(
                          resolveThreadSummaryReference(thread),
                          tokenIndex,
                        ),
                      );
                    }}
                    onFocus={() => {
                      selectHashReferenceOption(index);
                    }}
                    onKeyDown={handleAutocompleteKeyDown}
                  >
                    <span className="composer__autocomplete-title">
                      <ThreadIcon size={13} aria-hidden="true" />
                      <span className="composer__autocomplete-label tooltip-target" data-tooltip={threadTitle}>
                        <HighlightedAutocompleteLabel
                          label={`#${threadLabel.replace(/^#/, "")}`}
                          matchAnywhere
                          query={hashReferenceTrigger?.query.trim() ?? ""}
                        />
                      </span>
                      {thread.agent ? <AgentThreadChip /> : null}
                      {thread.updatedAt ? (
                        <JumpPaletteRowTime
                          className="composer__autocomplete-time"
                          timestamp={thread.updatedAt}
                        />
                      ) : null}
                    </span>
                    <span className="composer__autocomplete-meta composer__autocomplete-meta--thread">
                      {thread.federation?.ref.target.scope === "remote" ? (
                        <InstanceChip
                          icon={thread.federation.celestialIcon}
                          instanceId={thread.federation.ref.target.instanceId}
                          label={thread.federation.instanceLabel}
                        />
                      ) : null}
                      {threadMeta ? (
                        <span className="composer__autocomplete-label">
                          {threadMeta}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </Fragment>
              );
            }

            const pullRequest = option.pullRequest;
            return (
              <Fragment key={key}>
                {showRemoteDivider ? (
                  <div
                    aria-hidden="true"
                    className="composer__autocomplete-section-divider"
                    role="presentation"
                  >
                    Other instances
                  </div>
                ) : null}
                <button
                  id={`${hashReferenceListboxId}-option-${index}`}
                  ref={(node) => {
                    autocompleteOptionRefs.current[index] = node;
                  }}
                  aria-selected={index === activeHashReferenceIndex}
                  className={`composer__autocomplete-option${index === activeHashReferenceIndex ? " is-active" : ""}`}
                  role="option"
                  tabIndex={index === activeHashReferenceIndex ? 0 : -1}
                  title={pullRequest.title || pullRequest.url}
                  type="button"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    applyHashReference((tokenIndex) =>
                      createComposerPullRequestToken(pullRequest, tokenIndex),
                    );
                  }}
                  onClick={() => {
                    applyHashReference((tokenIndex) =>
                      createComposerPullRequestToken(pullRequest, tokenIndex),
                    );
                  }}
                  onFocus={() => {
                    selectHashReferenceOption(index);
                  }}
                  onKeyDown={handleAutocompleteKeyDown}
                >
                  <span className="composer__autocomplete-title">
                    <PullRequestIcon size={13} aria-hidden="true" />
                    <span className="composer__autocomplete-label">
                      {`${pullRequest.org}/${pullRequest.repo}#${pullRequest.number}`}
                    </span>
                    <span className="composer__autocomplete-source">
                      Pull request
                    </span>
                  </span>
                  <span className="composer__autocomplete-meta composer__autocomplete-meta--single-line">
                    {pullRequest.title || pullRequest.url}
                  </span>
                </button>
              </Fragment>
            );
          })}
          {federatedHashSearchLoading ? (
            <div
              aria-hidden="true"
              className="composer__autocomplete-remote-loading"
              role="presentation"
            >
              Searching other instances…
            </div>
          ) : null}
          </div>
        </div>
      ) : null
    );
  }

  /**
   * The review composer's reviewer: the same model pill as the composer, with
   * a provider rail of the backends that can run a review and the recent
   * reviewers behind its Recent tab. Its picks only patch the review config;
   * the thread's own settings stay as they are.
   */
  function buildReviewerModelSettingsPicker(): ModelSettingsPickerProps {
    const reviewerBackend = reviewerSelection.backend;
    const modelOf = (
      summary: BackendSummary | undefined,
      id: string | undefined,
    ): ModelOption | undefined =>
      findModelOption(summary?.launchpadOptions?.models ?? [], id);
    const { stops, hasModelDefault } = splitEffortChoices(reviewerReasoningOptions);
    // Each Codex model provider is its own rail entry, as on a new thread,
    // so the checked entry is the provider the pill names.
    const reviewerProviderEntries = buildProviderPickerEntries(reviewerBackendOptions);
    const reviewerProviderChoices = providerPickerDropdownOptions(reviewerProviderEntries, props.backends);
    const threadSummary = props.backends?.find(
      (candidate) => candidate.kind === props.thread?.source,
    );
    // A thread whose provider cannot review falls back to another provider's
    // defaults, so "this thread's settings" would name the wrong thing.
    const threadReviews = !threadSummary || threadSummary.capabilities.startReview === true;
    return {
      id: "composer-review-model-settings",
      ariaLabel: "Reviewer model",
      testId: "composer-review-model-settings",
      // The rim says the reviewer differs from what Reset puts back.
      changed: reviewerOverridden,
      provider: {
        label: reviewerBackend
          ? formatOwnerProviderLabel(reviewerBackend, reviewerSelection.model?.id, props.backends)
          : "Reviewer",
        showInPill: true,
        choices: {
          options: reviewerProviderChoices.options,
          value: reviewerBackend
            ? providerPickerValue(reviewerBackend, reviewerSelection.model?.id)
            : "",
          onChange: (value) => {
            const entry = reviewerProviderEntries.find((candidate) => candidate.value === value);
            if (!entry) return;
            // A Codex or OpenCode entry names its provider through the model id,
            // so moving between entries picks that provider's model.
            const model = entry.backend === "codex" || entry.backend === "acp:opencode"
              ? (entry.models.find((candidate) => candidate.current) ?? entry.models[0])?.id
              : undefined;
            patchReviewer(() => ({ backend: entry.backend, ...(model ? { model } : {}) }));
          },
        },
      },
      model: {
        value: reviewerSelection.model?.id ?? "",
        label: reviewerSelection.model?.label ?? reviewerSelection.model?.id ?? "Default model",
        kind: reviewerBackend,
        models: reviewerModelOptions,
        // The rail picks the Codex or OpenCode model provider, so the list
        // offers only that provider's models, as the composer's pill does.
        ...(reviewerBackend === "codex" || reviewerBackend === "acp:opencode"
          ? { thread: { model: reviewerSelection.model?.id } }
          : {}),
        emptyOptions: [{ value: "", label: "Default model" }],
        disabled: reviewerModelOptions.length === 0,
        onChange: (value) => {
          patchReviewer((current) => {
            const backend = current?.backend ?? reviewerBackend;
            const program = current?.cyberAccessProgram;
            return backend ? {
              backend,
              model: value,
              ...(program && modelCyberPrograms(findModelOption(reviewerModelOptions, value)).includes(program)
                ? { cyberAccessProgram: program }
                : {}),
            } : current;
          });
        },
        showCyberAvailability: reviewerBackend === "codex",
        // Another machine takes no choice for one review, so its reviews keep
        // the thread's access.
        ...(reviewerBackend === "codex" && reviewerAuthorityKey === "local" ? {
          cyber: {
            scope: "review" as const,
            program: reviewerSelection.cyberAccessProgram,
            onSelect: (cyberAccessProgram: CyberAccessProgram, value?: string) => {
              const model = value ?? reviewerSelection.model?.id;
              const reasoningEffort = model === reviewerSelection.model?.id
                ? reviewerSelection.reasoningEffort : undefined;
              patchReviewer(() => ({
                backend: "codex",
                ...(model ? { model } : {}),
                ...(reasoningEffort ? { reasoningEffort } : {}),
                cyberAccessProgram,
              }));
            },
          },
        } : {}),
      },
      ...(stops.length > 0 || hasModelDefault ? {
        effort: {
          stops,
          value: reviewerSelection.reasoningEffort,
          ...(hasModelDefault ? { defaultOption: { value: MODEL_DEFAULT_EFFORT, label: "Default" } } : {}),
          onChange: (reasoningEffort: string) => {
            patchReviewer((current) => {
              const backend = current?.backend ?? reviewerBackend;
              if (!backend) {
                return current;
              }
              return {
                backend,
                ...(reviewerSelection.model?.id
                  ? { model: reviewerSelection.model.id }
                  : {}),
                reasoningEffort,
                ...(current?.cyberAccessProgram ? { cyberAccessProgram: current.cyberAccessProgram } : {}),
              };
            });
          },
        },
      } : {}),
      // The row stays while the reviewer already matches, so the panel keeps
      // its height as the operator moves between providers.
      reset: {
        label: threadReviews ? "Use this thread's settings" : "Use the default reviewer",
        currentLabel: threadReviews ? "Using this thread's settings" : "Using the default reviewer",
        current: !reviewerOverridden,
        onSelect: () => {
          patchReviewer(() => undefined);
        },
      },
      ...(resolvableReviewerRecents.length > 0 ? {
        recents: {
          label: "Recent reviewers",
          sections: [{
            heading: { title: "Recent", detail: "reviews" },
            rows: resolvableReviewerRecents.map((recent, index) => {
              const summary = reviewerBackendOptions.find(
                (candidate) => candidate.kind === recent.backend,
              );
              const model = modelOf(summary, recent.model) ?? getDefaultModelOption(summary);
              const efforts = getReasoningEffortsForModel(summary, model);
              return {
                // Identity is the list position, not the label: the store
                // dedupes on a wider tuple than the row shows.
                key: `reviewer-recent-${index}`,
                provider: formatOwnerProviderLabel(recent.backend, recent.model, props.backends),
                model: model?.label ?? recent.model ?? "Default model",
                ...(recent.reasoningEffort ? {
                  effort: recent.reasoningEffort,
                  effortStops: splitEffortChoices(efforts).stops,
                } : {}),
                ...recentProviderState(reviewerProviderChoices.options, recent.backend, recent.model),
                selected: index === activeReviewerRecentIndex,
                onPick: () => {
                  patchReviewer(() => recent);
                },
              };
            }),
          }],
        },
      } : {}),
    };
  }

  /**
   * The model pill's props: provider, model, effort and speed in one control.
   * The provider rail is offered only while starting a thread; a thread's
   * provider is fixed, so the panel names it instead.
   */
  function buildComposerModelSettingsPicker(): Omit<ModelSettingsPickerProps, "id" | "disabled" | "size" | "testId"> | undefined {
    if (!props.launchpad && !props.thread) return undefined;
    const hasModels = Boolean(backend?.launchpadOptions?.models?.length);
    const offersProviders = Boolean(props.launchpad && providerOptions.length > 0);
    const efforts = supportsReasoning ? getReasoningEffortsForModel(backend, selectedModelOption) : [];
    // A provider can list efforts without a model catalog; the effort bar
    // is still its control.
    if (!backend || (!hasModels && !offersProviders && efforts.length === 0)) return undefined;
    // What moving the launchpad to another provider sets, with its side
    // effects: a provider pick and a Recent row both start here.
    // `pickedModel` names the model to land on, as a search match does;
    // else it is the remembered, configured or default one.
    const providerChangePatch = (
      value: string,
      pickedModel?: string,
    ): Parameters<typeof handleLaunchpadPatch>[0] | undefined => {
      if (!props.launchpad) {
        return undefined;
      }
      const picked = parseProviderPickerValue(value);
      const nextBackend = picked.backend as NavigationLaunchpadDraft["backend"];
      const pickedEntry = providerPickerEntries.find((entry) => entry.value === value);
      const hasRememberedModel = Boolean(
        props.launchpad.providerSettings?.[value]?.model,
      );
      if (nextBackend.startsWith("acp:") && !hasRememberedModel) {
        pendingProviderSelectionKeyRef.current =
          `${props.launchpad.directoryKey}:${nextBackend}`;
      } else {
        pendingProviderSelectionKeyRef.current = undefined;
      }
      if (
        !nextBackend.startsWith("acp:")
        || !props.onProviderSelected
      ) {
        void refreshProviderCatalogOnFirstSelection(
          props.desktopApi,
          nextBackend,
          filesystemFederationTarget,
        );
      }
      const nextSummary = props.backends?.find((candidate) => candidate.kind === nextBackend);
      const remembered = props.launchpad.providerSettings?.[value];
      const configuredDefaults = filesystemFederationTarget?.scope === "remote"
        ? nextSummary?.modelProviderDefaults?.[value] ?? (value === nextBackend ? nextSummary?.modelDefaults : undefined)
        : props.providerModelDefaults?.[value] ?? nextSummary?.modelProviderDefaults?.[value]
          ?? (value === nextBackend ? nextSummary?.modelDefaults : undefined);
      // A Codex or OpenCode entry offers only that provider's models, so its
      // model is chosen there.
      const isScopedProvider = nextBackend === "codex" || nextBackend === "acp:opencode";
      const ownerModels = isScopedProvider
        ? pickedEntry?.models ?? []
        : nextSummary?.launchpadOptions?.models ?? [];
      const defaultOption = getDefaultModelOption(nextSummary);
      const ownerModel = (pickedModel
        ? findModelOption(ownerModels, pickedModel) ?? findModelOption(pickedEntry?.models ?? [], pickedModel)
        : undefined)
        ?? findModelOption(ownerModels, remembered?.model)
        ?? findModelOption(ownerModels, configuredDefaults?.model)
        ?? (isScopedProvider
          ? ownerModels.find((candidate) => candidate.id === defaultOption?.id) ?? ownerModels[0]
          : defaultOption);
      const ownerEffort = ownerModel
        ? remembered?.reasoningEffortsByModel?.[ownerModel.id]
          ?? (remembered?.model === ownerModel.id ? remembered.reasoningEffort : undefined)
          ?? configuredDefaults?.reasoningEffortsByModel[ownerModel.id]
        : undefined;
      const effectiveProviderDefaults = filesystemFederationTarget?.scope === "remote"
        ? nextSummary?.modelProviderDefaults
        : props.providerModelDefaults ?? nextSummary?.modelProviderDefaults;
      return {
        backend: nextBackend,
        ...(nextBackend === "codex" ? {
          codexModelProviderId: picked.codexModelProviderId,
          executionMode: remembered?.executionMode
            ?? configuredDefaults?.executionMode
            ?? resolveDefaultLaunchpadExecutionMode(value, effectiveProviderDefaults),
        } : {}),
        // A Codex or OpenCode choice names its provider through the model
        // id, so moving between entries sets the model. The remembered effort,
        // Fast mode and tier still restore as they do for any other provider.
        ...(isScopedProvider || filesystemFederationTarget?.scope === "remote" || pickedModel ? {
          model: pickedModel ?? ownerModel?.id,
          // A picked model without the flag reasons when its provider does,
          // as a model pick on the rail's own provider decides.
          reasoningEffort: ownerModel?.supportsReasoning
            ?? (pickedModel ? Boolean(nextSummary?.launchpadOptions?.reasoningEfforts?.length) : false)
            ? getReasoningEffortValue(nextSummary, ownerModel, ownerEffort)
            : undefined,
          fastMode: ownerModel?.supportsFast ? remembered?.fastMode : undefined,
          serviceTier: ownerModel?.serviceTiers?.includes(remembered?.serviceTier ?? "")
            || (ownerModel?.supportsFast && ["fast", "priority"].includes(remembered?.serviceTier ?? ""))
            ? remembered?.serviceTier
            : undefined,
        } : {}),
      };
    };
    const onProviderChange = (value: string): void => {
      const patch = providerChangePatch(value);
      if (patch) handleLaunchpadPatch(patch, { keepFocus: true });
    };
    const onModelChange = (model: string, program?: CyberAccessProgram): void => {
      const programPatch = program ? { cyberAccessProgram: program } : {};
      const nextModelOption = backend.launchpadOptions?.models?.find(
        (option) => option.id === model
      );
      const nextSupportsReasoning =
        nextModelOption?.supportsReasoning ??
        Boolean(backend.launchpadOptions?.reasoningEfforts?.length);
      const nextSupportsFast =
        backend.kind === "codex"
          ? nextModelOption?.supportsFast ??
            backend.launchpadOptions?.supportsFastMode ??
            false
          : false;
      if (props.launchpad) {
        handleLaunchpadPatch({
          model,
          ...(nextSupportsFast ? {} : { fastMode: undefined }),
          ...programPatch,
          ...(filesystemFederationTarget?.scope === "remote" ? {
            reasoningEffort: nextSupportsReasoning
              ? getReasoningEffortValue(backend, nextModelOption,
                  props.launchpad.providerSettings?.[navigationLaunchpadProviderKey(props.launchpad)]?.reasoningEffortsByModel?.[model]
                    ?? props.launchpad.reasoningEffort)
              : undefined,
            serviceTier: nextModelOption?.serviceTiers?.includes(props.launchpad.serviceTier ?? "")
              || (nextSupportsFast && ["fast", "priority"].includes(props.launchpad.serviceTier ?? ""))
              ? props.launchpad.serviceTier
              : undefined,
          } : {}),
        }, { keepFocus: true, explicitModelSelection: true });
        return;
      }
      if (nextSupportsReasoning) {
        handleThreadModelSettingsPatch({
          model,
          ...(nextSupportsFast ? {} : { fastMode: undefined }),
          ...programPatch,
        });
        return;
      }
      const patch = {
        model,
        reasoningEffort: undefined,
        ...(nextSupportsFast ? {} : { fastMode: undefined }),
        ...programPatch,
      };
      handleThreadModelSettingsPatch(patch);
    };
    const providerChoices = offersProviders
      ? providerPickerDropdownOptions(providerPickerEntries, props.backends)
      : undefined;
    const providerValue = props.launchpad ? navigationLaunchpadProviderKey(props.launchpad) : undefined;
    const providerLabel = props.launchpad
      ? providerChoices?.options.find((option) => option.value === providerValue)?.label
        ?? formatBackendLabel(backend.kind, props.backends)
      : formatOwnerProviderLabel(props.thread?.source ?? backend.kind, props.thread?.model, props.backends);
    const { stops, hasModelDefault } = splitEffortChoices(efforts);
    const fastOnly = supportsFast && !speedOptions.includes("ultrafast");
    const applySettings = (
      patch: Partial<Pick<NavigationThreadSummary, "reasoningEffort" | "serviceTier" | "fastMode" | "cyberAccessProgram">>,
    ): void => {
      if (props.launchpad) {
        handleLaunchpadPatch(patch, { keepFocus: true, explicitModelSelection: "reasoningEffort" in patch });
        return;
      }
      handleThreadModelSettingsPatch(patch);
    };
    const selectedModelUnavailable = Boolean(
      selectedModelOption
      && modelOptions.length > 0
      && !findModelOption(modelOptions, selectedModelOption.id),
    );
    const modelLabel = isRetiredDaybreakAlias(selectedModelOption?.id) ? "Retired model" : selectedModelUnavailable
      ? `${selectedModelOption?.label ?? selectedModelOption?.id} (unavailable)`
      : selectedModelOption?.label ?? selectedModelOption?.id ?? "Default model";
    // A new thread can start on any provider, so it is offered the whole
    // settings recent threads started with, one click each.
    const recentRows = providerChoices && props.launchpad
      ? newThreadRecents({
          composer: newThreadRecentLists.composer,
          todoDispatch: newThreadRecentLists.todoDispatch,
          backends: props.backends ?? [],
          ...(filesystemFederationTarget?.scope === "remote"
            ? {}
            : { codexFastAllowed: props.codexFastAllowed }),
        })
      : [];
    // A Recent row applies its whole setting and keeps the panel open, so
    // the row's effort and speed can be changed next, under Current.
    const pickRecent = (row: NewThreadRecent, picker: ModelSettingsPickContext): void => {
      const value = providerPickerValue(row.recent.backend, row.recent.model);
      const codex = row.recent.backend === "codex";
      const base = value === providerValue ? {} : providerChangePatch(value) ?? {};
      const program = value === providerValue ? currentSettings?.cyberAccessProgram : undefined;
      const keepAccess = isDaybreak(program) && cyberProgramStanding(program, row.model) !== "denied";
      if (isDaybreak(program) && !keepAccess) picker.showUndo();
      // The row names its model, so an agent's catalog refresh keeps it
      // rather than adopting that agent's default.
      if (row.recent.model) pendingProviderSelectionKeyRef.current = undefined;
      // An unset model or effort is the default, and replays as unset.
      handleLaunchpadPatch({
        ...base,
        backend: row.recent.backend,
        ...(codex ? { codexModelProviderId: parseProviderPickerValue(value).codexModelProviderId } : {}),
        model: row.recent.model,
        ...(codex ? { cyberAccessProgram: keepAccess ? program : undefined } : {}),
        reasoningEffort: row.recent.reasoningEffort,
        ...(codex ? codexSpeedSettings(row.speed) : {}),
      }, { keepFocus: true, explicitModelSelection: true });
    };
    // A search match on this provider is a model pick; on another it moves
    // the launchpad there as a provider pick does, landing on that model
    // with its remembered (else configured, else default) effort and speed.
    const pickSearch = (entry: ModelSettingsSearchEntry, picker: ModelSettingsPickContext): void => {
      if (!props.launchpad) return;
      if (entry.providerValue === providerValue) {
        const option = modelOptions.find((candidate) => candidate.id === entry.modelValue);
        const program = currentSettings?.cyberAccessProgram;
        const programs = modelCyberPrograms(option);
        if (isDaybreak(program) && !programs.includes(program) && programs.includes("standard")) {
          picker.showUndo();
          onModelChange(entry.modelValue, "standard");
        } else {
          onModelChange(entry.modelValue);
        }
        return;
      }
      const patch = providerChangePatch(entry.providerValue, entry.modelValue);
      if (!patch) return;
      // The pick names its model, so an agent's catalog refresh keeps it.
      pendingProviderSelectionKeyRef.current = undefined;
      handleLaunchpadPatch({
        ...patch,
        ...(parseProviderPickerValue(entry.providerValue).backend === "codex" ? { cyberAccessProgram: undefined } : {}),
      }, { keepFocus: true, explicitModelSelection: true });
    };
    // A row is the launchpad's own values, unset ones included.
    const recentSelected = (row: NewThreadRecent): boolean =>
      newThreadRecentMatchesLaunchpad({
        row,
        launchpad: props.launchpad,
        providerValue,
        backendKind: backend.kind,
        modelOptions,
        speedOptions,
      });
    return {
      provider: {
        label: providerLabel,
        showInPill: Boolean(props.launchpad),
        ...(props.launchpad ? {} : { note: "Fixed for this thread" }),
        ...(providerChoices && providerValue !== undefined ? {
          choices: {
            options: providerChoices.options,
            value: providerValue,
            onChange: onProviderChange,
          },
        } : {}),
      },
      model: {
        value: selectedModelOption?.id ?? "",
        label: modelLabel,
        kind: backend.kind,
        models: modelOptions,
        thread: props.launchpad ? launchpadModelScope : props.thread,
        leadingOptions: selectedModelUnavailable && selectedModelOption && !isRetiredDaybreakAlias(selectedModelOption.id)
          ? [{
              value: selectedModelOption.id,
              label: selectedModelOption.id,
              disabled: true,
              description: props.launchpad
                ? "This model is absent from this provider's catalog. Choose an available model."
                : `Not available in this provider's catalog. ${UNAVAILABLE_MODEL_SWITCH_COST_NOTE}`,
            }]
          : [],
        emptyOptions: [{ value: "", label: "Default model" }],
        disabled: !hasModels,
        onChange: onModelChange,
        ...(backend.kind === "codex" && !codexProviderIdOfModel(selectedModelOption?.id) ? {
          cyber: {
            program: currentSettings?.cyberAccessProgram,
            onReset: resetCyberAccess,
            onSelect: (program: CyberAccessProgram, model?: string) => {
              if (model && model !== selectedModelOption?.id) onModelChange(model, program);
              else applySettings({ cyberAccessProgram: program });
            },
          },
        } : {}),
      },
      ...(stops.length > 0 || hasModelDefault ? {
        effort: {
          stops,
          value: selectedReasoningEffort,
          ...(hasModelDefault ? { defaultOption: { value: MODEL_DEFAULT_EFFORT, label: "Default" } } : {}),
          onChange: (reasoningEffort: string) => applySettings({ reasoningEffort }),
        },
      } : {}),
      ...(fastModeOff ? { speed: FAST_MODE_OFF } : speedOptions.includes("ultrafast") ? {
        speed: {
          options: speedOptions,
          value: selectedSpeed,
          onChange: (speed: CodexSpeed) => applySettings(codexSpeedSettings(speed)),
        },
      } : fastOnly ? {
        speed: {
          options: ["standard", "fast"] as CodexSpeed[],
          value: selectedSpeed === "fast" ? "fast" as const : "standard" as const,
          onChange: (speed: CodexSpeed) => applySettings(
            speed === "fast"
              ? { fastMode: true }
              : {
                  fastMode: false,
                  ...(currentSettings?.serviceTier === "fast"
                    || currentSettings?.serviceTier === "priority"
                    ? { serviceTier: undefined }
                    : {}),
                },
          ),
        },
      } : {}),
      // The row stays while the draft matches the default, stating so, so the
      // panel does not change height as the operator moves between providers.
      ...(props.launchpad && profileModelOption ? {
        reset: {
          label: "Use AI Providers default",
          currentLabel: "Using AI Providers default",
          current: !launchpadDiffersFromProfileDefaults && !isDaybreak(currentSettings?.cyberAccessProgram),
          detail: [
            profileModelOption.label ?? profileModelOption.id,
            profileReasoningOptions.length > 0 ? profileReasoningEffort : undefined,
          ].filter(Boolean).join(" · "),
          onSelect: () => handleLaunchpadPatch({
            model: profileModelOption.id,
            cyberAccessProgram: undefined,
            reasoningEffort:
              profileReasoningOptions.length > 0
                ? profileReasoningEffort
                : undefined,
          }, { keepFocus: true }),
        },
      } : {}),
      onOpenProviderSettings: filesystemFederationTarget?.scope !== "remote" ? props.onOpenProviderSettings : undefined,
      ...(modelMenuFootnote ? { footnote: modelMenuFootnote } : {}),
      ...(providerChoices && props.launchpad ? {
        search: {
          entries: () => modelSettingsSearchEntries(providerPickerEntries, providerChoices.options),
          onPick: pickSearch,
        },
      } : {}),
      ...(recentRows.length > 0 ? {
        recents: {
          startOpen: true,
          label: "Recent settings",
          sections: [{
            heading: { title: "Recent", detail: "all threads" },
            rows: recentRows.map((row, index) => {
              const efforts = row.model?.supportsReasoning === false
                ? []
                : row.model?.reasoningEfforts ?? row.backend.launchpadOptions?.reasoningEfforts ?? [];
              return {
                key: `recent-${index}`,
                provider: formatOwnerProviderLabel(row.recent.backend, row.recent.model, props.backends),
                model: row.model?.label ?? row.recent.model ?? "Default model",
                ...(row.recent.reasoningEffort ? {
                  effort: row.recent.reasoningEffort,
                  effortStops: splitEffortChoices(efforts).stops,
                } : {}),
                speed: row.speed,
                ...(providerChoices
                  ? recentProviderState(providerChoices.options, row.recent.backend, row.recent.model)
                  : {}),
                selected: recentSelected(row),
                onPick: (picker: ModelSettingsPickContext) => pickRecent(row, picker),
              };
            }),
          }],
        },
      } : {}),
      onOpenChange: (open: boolean) => {
        if (open) newThreadRecentLists.refresh();
      },
    };
  }

  /**
   * A control that folds into ⋮ with `tier` when the row runs out of room
   * (`useComposerRowFold`). A folded control stays mounted, out of the flow
   * and inert, so the row can still measure it. `live` keeps a folded
   * control's own popover usable while ⋮ has opened it.
   */
  function renderFoldSlot(
    tier: ComposerFoldTier | undefined,
    control: ReactNode,
    live = false,
  ): ReactNode {
    if (tier !== undefined && !composerTierShown(tier)) return null;
    const folded = tier !== undefined
      && isComposerTierFolded(tier, composerRowFold.foldedTierCount);
    return (
      <span
        aria-hidden={folded && !live ? true : undefined}
        className={`composer__fold-slot${folded ? " is-folded" : ""}${folded && live ? " is-live" : ""}`}
        data-composer-fold={tier}
        inert={folded && !live}
      >
        {configurationReadOnly && (tier === "details" || tier === "run") ? (
          <fieldset className="composer__pending-controls" disabled>{control}</fieldset>
        ) : control}
      </span>
    );
  }

  function composerTierFolded(tier: ComposerFoldTier): boolean {
    return composerTierShown(tier)
      && isComposerTierFolded(tier, composerRowFold.foldedTierCount);
  }

  /** A cold selection has no configuration to display. A warm selection can show its preview. */
  function composerTierShown(tier: ComposerFoldTier): boolean {
    const configurationPending = configurationReadOnly && !preview;
    return !configurationPending || (tier !== "details" && tier !== "run");
  }

  /** The `skillProfile` row of the control row, read by the row and by ⋮. */
  function composerSkillProfileProps() {
    return {
      profiles: props.codexSkillProfiles,
      selected: launchpadSkillProfile,
      selectionId: props.launchpad?.codexSkillProfileId,
      snapshot: controlSkillProfile,
      disabled: launchpadSubmitting || composerDisabled,
      onChange: props.launchpad
        ? (id: string | null) => handleLaunchpadPatch({ codexSkillProfileId: id })
        : undefined,
      onEdit: filesystemFederationTarget?.scope !== "remote" ? props.onOpenCodexSkillProfiles : undefined,
    };
  }

  /**
   * ⋮ rows for the controls the row has folded, in fold order. Each one does
   * what its control does, so nothing is out of reach on a narrow pane.
   */
  function renderFoldedComposerItems(close: () => void): ReactNode {
    // Plain actions come first, then each titled choice (Environment,
    // Skill profile...) as its own group between separators, so an
    // action never reads as one of the choices above it.
    const actions: ReactNode[] = [];
    const groups: ReactNode[][] = [];
    let runRows: ReactNode[] | undefined;
    const label = (text: string) => (
      <div className="composer-thread-options__section" key={`label:${text}`} role="presentation">
        {text}
      </div>
    );
    // A switch (`checked` given) reads as a checkbox item, like ⋮'s others.
    const action = (key: string, text: string, onSelect: () => void, disabled = false, checked?: boolean) => (
      <button
        aria-checked={checked}
        className="composer-dropdown__option"
        disabled={disabled}
        key={key}
        role={checked === undefined ? "menuitem" : "menuitemcheckbox"}
        type="button"
        onClick={() => {
          close();
          onSelect();
        }}
      >
        <span aria-hidden="true" className="composer-dropdown__check" />
        {text}
      </button>
    );
    const configurationAction = (key: string, text: string, onSelect: () => void, disabled = false) =>
      action(key, text, onSelect, configurationReadOnly || disabled);
    const choices = (
      key: string,
      title: string,
      options: readonly { label: string; value: string; disabled?: boolean }[],
      value: string,
      onSelect: (value: string) => void,
      disabled = false,
    ) => [
      label(title),
      ...options.map((option) => (
        <button
          aria-checked={option.value === value}
          className="composer-dropdown__option"
          disabled={configurationReadOnly || disabled || option.disabled}
          key={`${key}:${option.value}`}
          role="menuitemradio"
          type="button"
          onClick={() => {
            close();
            if (option.value !== value) onSelect(option.value);
          }}
        >
          <span aria-hidden="true" className="composer-dropdown__check">
            {option.value === value ? "✓" : ""}
          </span>
          {option.label}
        </button>
      )),
    ];

    if (composerTierFolded("details")) {
      if (props.thread && props.onPickAndAttachDirectoryToThread && !(workspaceLabel && threadWorkspace)) {
        // The row's control explains in a tooltip why a remote thread can't
        // add one; a menu row has no tooltip, so it says so itself.
        actions.push(configurationAction("add-directory", filesystemFederationTarget
          ? "Add directory… (local instance only)"
          : "Add directory…", () => {
          props.onClearPickDirectoryError?.();
          props.onPickAndAttachDirectoryToThread?.();
        }, props.pickingDirectory || Boolean(filesystemFederationTarget)));
      }
      if (props.thread && showPrAutoDispatchToggle) {
        actions.push(configurationAction("pr-automation", "Pull request automation…",
          () => setPrMenuOpenRequest((current) => current + 1)));
      }
      if ((props.launchpad || props.thread) && backend?.launchpadOptions?.serviceTiers?.length) {
        groups.push(choices(
          "service-tier",
          "Service tier",
          backend.launchpadOptions.serviceTiers.map((tier) => ({ label: tier, value: tier })),
          selectedServiceTier ?? "",
          (serviceTier) => {
            if (props.launchpad) handleLaunchpadPatch({ serviceTier });
            else handleThreadModelSettingsPatch({ serviceTier });
          },
          launchpadSubmitting,
        ));
      }
      if (controlSkillProfile || props.launchpad?.backend === "codex") {
        const skillProfile = composerSkillProfileProps();
        if (skillProfile.snapshot) {
          const { label: snapshotLabel } = describeCodexSkillProfileSnapshot(skillProfile.snapshot, skillProfile.profiles);
          groups.push([label(`Skill profile · ${snapshotLabel}`)]);
        } else {
          const skillChoices = codexSkillProfileOptions(skillProfile);
          if (skillChoices) {
            const skillGroup = choices(
              "skill-profile",
              "Skill profile",
              skillChoices.options,
              skillProfile.selectionId ?? "",
              (value) => skillProfile.onChange?.(value || null),
              skillProfile.disabled,
            );
            if (skillProfile.onEdit) {
              skillGroup.push(configurationAction("skill-profile-edit", "Edit skill profiles…", skillProfile.onEdit));
            }
            groups.push(skillGroup);
          }
        }
      }
      if (workspaceOpenPath && editorApplication) {
        actions.push(configurationAction("editor", `Open in ${editorApplication.name}`,
          () => void openWorkspaceApplication(editorApplication)));
      }
      if (workspaceOpenPath && terminalApplication) {
        actions.push(configurationAction("terminal-app", `Open in ${terminalApplication.name}`,
          () => void openWorkspaceApplication(terminalApplication)));
      }
      if (localPresetLaunchpadForRow()?.agent) {
        const presetLaunchpad = localPresetLaunchpadForRow()!;
        actions.push(configurationAction("agent-preset", `Agent · ${presetLaunchpad.agent!.name}…`,
          () => setAgentPresetScope(presetLaunchpad.directoryKey), launchpadSubmitting));
      }
    }
    if (supportsPlanMode && !planModeEnabled && composerTierFolded("details")) {
      actions.push(action("plan", "Plan mode", () => setPlanModeEnabled(true), sending, false));
    }
    // The Run split folds whole and keeps its shape: its ▶ becomes a row that
    // runs the selected command, and its dropdown a submenu. Listing every
    // environment and command inline made ⋮ taller than the window.
    const runSplit = composerTierFolded("run") ? composerRunSplitProps() : undefined;
    if (runSplit) {
      // A thread whose configuration is still loading shows a preview: it
      // can be read, not changed.
      const folded: ComposerRunSplitProps = configurationReadOnly
        ? { ...runSplit, environmentDisabled: true, runDisabled: true, editAction: undefined }
        : runSplit;
      const selectedCommand = folded.commands.find((command) => command.id === folded.selectedCommandId);
      const environmentName = folded.environments.find((environment) => environment.id === folded.environmentId)?.name
        ?? "No environment";
      runRows = [
        ...(selectedCommand ? [
          <button
            aria-busy={selectedCommand.starting || undefined}
            className="composer-dropdown__option"
            disabled={folded.runDisabled || folded.busy || selectedCommand.starting}
            key="run"
            role="menuitem"
            type="button"
            onClick={() => {
              close();
              folded.onRun();
            }}
          >
            <span aria-hidden="true" className="composer-dropdown__check">
              {selectedCommand.starting ? (
                <PendingSpinner
                  pairing="standalone"
                  standaloneReason="The folded Run row swaps its play glyph for a bare ring; its label still names the command."
                />
              ) : (
                <PlayIcon size={11} aria-hidden="true" />
              )}
            </span>
            {`Run ${selectedCommand.name}`}
          </button>,
        ] : []),
        <ComposerMenuCascade
          // The commands, used most, are its last rows: they open beside ⋮'s row.
          align="end"
          closeMenu={close}
          // As the split's menu button: the environment being replaced owns
          // these commands, and a second switch must wait for this one.
          disabled={folded.busy}
          key="environment"
          leading={<span aria-hidden="true" className="composer-dropdown__check" />}
          label={(
            <>
              Environment{" "}
              <span className="composer-thread-options__note">· {environmentName}</span>
            </>
          )}
          menuLabel="Environment and commands"
        >
          {(closeAll) => <ComposerRunMenuItems {...folded} close={closeAll} />}
        </ComposerMenuCascade>,
      ];
    }
    if (composerTierFolded("dictation") && dictationApi && dictation.phase === "idle" && !preparingSend) {
      actions.push(action("dictation", dictationLabel, toggleDictation, launchpadSubmitting || forking));
    }
    if (composerTierFolded("attach") && composerHasReferencePicker()) {
      actions.push(action("attach", "Add reference…", () => {
        setAddReferenceMenuOpen(true);
        void refreshRecentFileReferences();
      }, launchpadSubmitting));
    }
    // Nearest ⋮ last: the choices, then the actions, then the Run split.
    const blocks = [
      ...groups,
      ...(actions.length > 0 ? [actions] : []),
      ...(runRows ? [runRows] : []),
    ];
    return blocks.length > 0
      ? blocks.flatMap((block, index) => index === 0 ? block : [
          <div className="composer-dropdown__separator" key={`separator:${index}`} role="separator" />,
          ...block,
        ])
      : undefined;
  }

  /**
   * The Run split's props, or undefined when the thread has no environment to
   * show. The split renders them in the row; folded under ⋮, the same props
   * become a run row and a submenu.
   */
  function composerRunSplitProps(): ComposerRunSplitProps | undefined {
    if (props.launchpad || (threadCodexEnvironmentPickerOptions.length === 0 && !controlRuntime)) {
      return undefined;
    }
    return {
      busy: threadEnvironmentBusy,
      commands: controlRuntime && props.thread
        ? threadCodexEnvironmentActions.map((environmentAction) => ({
            id: environmentAction.id,
            name: environmentAction.name,
            starting: sameThreadEnvActionStartingKey(threadEnvActionStarting, {
              actionId: environmentAction.id,
              backend: props.thread!.source,
              threadId: props.thread!.id,
            }),
          }))
        : [],
      editAction: environmentMenuAction,
      environmentDisabled: !props.desktopApi?.setCodexThreadEnvironment,
      environmentId: threadEnvironmentValue,
      environments: threadCodexEnvironmentPickerOptions.map((environment) => ({
        id: environment.id,
        name: environment.name,
        // Main re-reads the workspace to select one, so an
        // environment it cannot find is listed but not chosen.
        unavailableReason: threadEnvironment.missingIds.has(environment.id)
          ? "Not found in this workspace"
          : undefined,
      })),
      runDisabled: !props.desktopApi?.runCodexEnvironmentAction,
      selectedCommandId: selectedThreadCodexAction?.id,
      onRun: (command) => {
        void runThreadCodexEnvironmentAction(command
          ? threadCodexEnvironmentActions.find((candidate) => candidate.id === command.id)
          : undefined);
      },
      onSelectCommand: (commandId) => {
        void setThreadCodexEnvironment(
          props.thread?.codexEnvironmentRuntime?.environmentId,
          commandId,
        );
      },
      onSelectEnvironment: (value) => { void selectThreadEnvironment(value); },
    };
  }

  function composerHasReferencePicker(): boolean {
    return Boolean(props.onPickDirectoryForReference || props.desktopApi?.pickFileFromDisk);
  }

  function localPresetLaunchpadForRow() {
    return props.desktopApi?.manageAgentPresets && props.onUpdateLaunchpad
      && filesystemFederationTarget?.scope !== "remote" ? props.launchpad : undefined;
  }

  function renderLaunchpadMachineChip(): ReactNode {
    if (!props.launchpad || !launchpadMachine) return null;
    return (
      <LaunchpadMachineChip
        control={launchpadMachine}
        disabled={launchpadSubmitting}
        menuPlacement="below"
        onRetarget={(instanceId) => {
          void (async () => {
            const sourceScopeKey = latestDraftSnapshotRef.current.scopeKey;
            const plan = await launchpadMachine.planRetarget?.(instanceId);
            // The peer read can take a while. A draft only follows the
            // operator if they are still on the launchpad it came from.
            if (!plan || latestDraftSnapshotRef.current.scopeKey !== sourceScopeKey) {
              return;
            }
            // The draft moves to the picked machine's launchpad.
            prepareDraftRetarget(
              plan.directoryKey,
              instanceId ? { scope: "remote", instanceId } : undefined,
            );
            await plan.open();
          })();
        }}
      />
    );
  }

  function renderLaunchpadWorkspaceBar(): ReactNode {
    if (!props.launchpad) return null;
    const hasProjectPicker = Boolean(props.onSelectDirectoryFromPicker || props.onPickAndRegisterDirectory);
    return (
      <LaunchpadWorkspaceBar
        launchpad={props.launchpad}
        directory={props.directory}
        directories={props.directories ?? []}
        disabled={launchpadSubmitting || preparingSend}
        canUpdateLaunchpad={Boolean(props.onUpdateLaunchpad)}
        isSameWorktreeSubthread={isSameWorktreeSubthreadLaunchpad(props.launchpad.directoryKey)}
        workspaceValue={launchpadWorkspaceValue}
        workspaceOptions={launchpadWorkspaceOptions}
        worktreeUnavailableReason={
          props.directory?.gitStatus?.worktreeCreationAvailable === false
            ? props.directory.gitStatus.worktreeCreationUnavailableReason
            : undefined
        }
        onRefreshWorktreeAvailability={
          props.directory?.gitStatus?.worktreeCreationAvailable === false
          && props.desktopApi?.refreshDirectoryGitStatuses
            ? () => {
                void props.desktopApi?.refreshDirectoryGitStatuses?.({
                  directoryKeys: [props.launchpad!.directoryKey],
                  federationTarget: filesystemFederationTarget,
                  force: true,
                });
              }
            : undefined
        }
        onChangeWorkMode={(workMode) => {
          handleLaunchpadPatch({ workMode });
        }}
        branchValue={
          normalizeSelectableLaunchpadBranch(props.launchpad.branchName) ??
          normalizeSelectableLaunchpadBranch(props.directory?.gitStatus?.currentBranch) ??
          props.directory?.gitStatus?.defaultBranch ??
          ""
        }
        branchOptions={launchpadBranchPickerOptions}
        onChangeBranch={(branchName) => {
          handleLaunchpadPatch({ branchName });
        }}
        environmentOptions={launchpadCodexEnvironmentOptions}
        environmentBusy={
          props.environmentSetup?.phase === "setup"
          && props.environmentSetup.status === "running"
        }
        environmentMenuAction={environmentMenuAction}
        onChangeEnvironment={(value) => {
          const environment = launchpadCodexEnvironmentOptions.find(
            (candidate) => candidate.id === value,
          );
          handleLaunchpadPatch({
            codexEnvironmentId: environment?.id,
            codexEnvironmentExecutionTarget: environment
              ? props.launchpad?.codexEnvironmentExecutionTarget ?? "local"
              : undefined,
            codexEnvironmentActionId: undefined,
          });
        }}
        hasProjectPicker={hasProjectPicker}
        nativePickingDisabled={Boolean(filesystemFederationTarget)}
        pickDirectoryError={props.pickDirectoryError}
        pickingDirectory={props.pickingDirectory}
        onSelectDirectory={(directory) => {
          props.onClearPickDirectoryError?.();
          prepareDraftRetarget(
            directory.key,
            props.launchpad?.federationTarget,
          );
          props.onSelectDirectoryFromPicker?.(directory);
        }}
        onSelectNoDirectory={
          props.onSelectNoDirectoryFromPicker
            ? () => {
                props.onClearPickDirectoryError?.();
                props.onSelectNoDirectoryFromPicker?.();
              }
            : undefined
        }
        onPickDirectoryFromDisk={
          props.onPickAndRegisterDirectory
            ? () => {
                props.onClearPickDirectoryError?.();
                props.onPickAndRegisterDirectory?.();
              }
            : undefined
        }
        machineChip={
          launchpadMachine && props.launchpadMachineChipHost === undefined
            ? renderLaunchpadMachineChip()
            : undefined
        }
      />
    );
  }

  /**
   * Where an existing thread runs, as one icon: its directories, Add
   * directory, and the handoffs that change its checkout. A thread with no
   * directory yet shows only Add directory.
   */
  function renderThreadWhere(): ReactNode {
    if (props.launchpad || !props.thread) return null;
    const thread = props.thread;
    const canAddDirectory = Boolean(props.onPickAndAttachDirectoryToThread);
    const addDirectoryDisabled = props.pickingDirectory || Boolean(filesystemFederationTarget);
    const addDirectory = () => {
      setWorkspaceMenuOpen(false);
      props.onClearPickDirectoryError?.();
      props.onPickAndAttachDirectoryToThread?.();
    };
    if (!workspaceLabel || !threadWorkspace) {
      if (!canAddDirectory) return null;
      const tooltip = filesystemFederationTarget
        ? REMOTE_NATIVE_PICKER_TOOLTIP
        : props.pickingDirectory ? "Adding directory…" : "Add directory";
      return renderFoldSlot("details", (
        <button
          aria-busy={props.pickingDirectory || undefined}
          aria-label="Add directory"
          className="composer__toggle composer__attach-directory-button tooltip-target"
          data-tooltip={tooltip}
          disabled={addDirectoryDisabled}
          type="button"
          onClick={addDirectory}
        >
          <FolderPlusIcon size={14} aria-hidden="true" />
        </button>
      ));
    }
    const directories = thread.linkedDirectories;
    const primary = directories.find((directory) => directory.kind === threadWorkspace.mode)
      ?? directories[0];
    const primaryName = primary?.label || threadWorkspace.repositoryPath;
    const checkout = threadWorkspace.mode === "worktree" ? "worktree" : "local checkout";
    const others = directories.length - 1;
    const label = `Where: ${primaryName}, ${checkout}${primary?.gitBranch ? ` on ${primary.gitBranch}` : ""}${
      others > 0 ? `, and ${others} more ${others === 1 ? "directory" : "directories"}` : ""
    }`;
    const handoffs: { direction: HandoffThreadWorkspaceRequest["direction"]; disabled: boolean }[] = [
      ...(threadWorkspace.mode === "worktree"
        ? [{ direction: "worktree-to-worktree" as const, disabled: !canHandoffThreadWorkspace }]
        : []),
      {
        direction: threadWorkspace.mode === "worktree" ? "worktree-to-local" : "local-to-worktree",
        disabled: !canHandoffThreadWorkspace,
      },
      { direction: "to-project", disabled: !canMoveThreadProject },
    ];
    return (
      <ComposerWhere
        directoryCount={directories.length}
        label={label}
        mode={threadWorkspace.mode}
        open={workspaceMenuOpen}
        panelLabel="Where this thread runs"
        onOpenChange={setWorkspaceMenuOpen}
      >
        <ComposerWhereSection label={directories.length > 1 ? "Directories" : "Directory"}>
          <ul className="composer-where__directories">
            {(directories.length > 0
              ? directories.map((directory) => ({
                  id: directory.id,
                  name: directory.label,
                  path: directory.worktreePath ?? directory.path,
                  branch: directory.gitBranch,
                  kind: directory.kind,
                }))
              : [{
                  id: threadWorkspace.sourcePath,
                  name: threadWorkspace.sourcePath,
                  path: threadWorkspace.sourcePath,
                  branch: undefined,
                  kind: "local" as const,
                }]
            ).map((directory) => (
              <li className="composer-where__directory" key={directory.id}>
                {directory.kind === "worktree"
                  ? <WorktreeIcon aria-hidden="true" className="composer-where__directory-icon is-worktree" size={13} />
                  : <FolderIcon aria-hidden="true" className="composer-where__directory-icon" size={13} />}
                <span className="composer-where__directory-text">
                  <span className="composer-where__directory-name">{directory.name}</span>
                  <span className="composer-where__directory-path" title={directory.path}>
                    {directory.path}
                    {directory.branch ? ` · ${directory.branch}` : ""}
                  </span>
                </span>
                <span className="composer-where__directory-kind">
                  {directory.kind === "worktree" ? "worktree" : "local"}
                </span>
              </li>
            ))}
          </ul>
          {canAddDirectory ? (
            <button
              className="composer-where__action"
              disabled={addDirectoryDisabled}
              type="button"
              onClick={addDirectory}
            >
              <FolderPlusIcon size={13} aria-hidden="true" />
              {props.pickingDirectory
                ? "Adding directory…"
                : filesystemFederationTarget
                  ? "Add directory… (local instance only)"
                  : "Add directory…"}
            </button>
          ) : null}
        </ComposerWhereSection>
        <ComposerWhereSection label="Primary workspace">
          {handoffs.map((handoff) => (
            <button
              className="composer-where__action"
              disabled={handoff.disabled}
              key={handoff.direction}
              type="button"
              onClick={() => openHandoffDialog(handoff.direction)}
            >
              {formatWorkspaceHandoffDirection(handoff.direction)}
            </button>
          ))}
        </ComposerWhereSection>
      </ComposerWhere>
    );
  }

  function renderComposerToolbar(): ReactNode {
    const modelSettingsPicker = buildComposerModelSettingsPicker();
    const localPresetLaunchpad = localPresetLaunchpadForRow();
    const skillProfile = composerSkillProfileProps();
    const attachFolded = composerTierFolded("attach");
    // Dictation that is listening never folds: its button is how it ends.
    const dictationTier: ComposerFoldTier | undefined = dictation.phase === "idle" ? "dictation" : undefined;
    return (
      props.launchpad || props.thread ? (
        <fieldset
          className="composer__pending-controls"
          disabled={preparingSend}
        >
          {props.thread && !props.launchpad && !backend?.launchpadOptions?.models?.length ? (
            // A thread's pill never names its provider, and without a model
            // list the pill (if any) holds only effort, so the provider
            // stays as a plain fact.
            <span className="composer__fixed-value">
              {formatOwnerProviderLabel(props.thread.source, props.thread.model, props.backends)}
            </span>
          ) : null}

          {/* The composer survives navigation. Remount both pickers so a held
              pointer or pending confirmation cannot follow it to another thread. */}
          {providerAccessControl &&
          (props.launchpad
            || (props.thread
              && (providerAccessControl.kind === "acp"
                ? Boolean(props.onSetAcpRuntimeOption)
                : Boolean(props.onSetExecutionMode)))) ? (
            <AccessPicker
              key={`access:${composerScopeKey}`}
              backend={backend?.kind}
              control={providerAccessControl}
              disabled={
                launchpadSubmitting
                || Boolean(props.updatingExecutionMode)
                || (!props.launchpad
                  && (providerAccessControl.kind === "acp"
                    ? !props.onSetAcpRuntimeOption
                    : !props.onSetExecutionMode))
              }
              midTurnActive={Boolean(props.thread && activeTurnId)}
              needsConfirmation={(option) =>
                option.requiresFullAccessConfirmation
                && requiresExecutionModeConfirmation(option.executionMode)}
              scope={props.launchpad ? "new thread" : "this thread"}
              onCommit={(option, confirmed) => {
                if (option.requiresFullAccessConfirmation) {
                  pendingAccessOptionRef.current = option;
                  if (confirmed) confirmExecutionModeSelection(option.executionMode);
                  else requestExecutionModeSelection(option.executionMode);
                  return;
                }
                if (props.launchpad) {
                  handleLaunchpadPatch(
                    launchpadPatchForProviderAccessOption({
                      option,
                      currentAcpRuntime: props.launchpad.acpRuntime,
                    }),
                    { keepFocus: true },
                  );
                  return;
                }
                if (providerAccessControl.kind === "acp" && option.kind === "acp" && option.acpOption.source !== "model") {
                  void props.onSetAcpRuntimeOption?.({
                    source: option.acpOption.source,
                    optionId: option.acpOption.optionId,
                    value: option.acpOption.value,
                  });
                  return;
                }
                pendingAccessOptionRef.current = option;
                applyExecutionModeSelection(option.executionMode);
              }}
            />
          ) : null}

          {modelSettingsPicker ? (
            <ModelSettingsPicker
              key={`model:${composerScopeKey}`}
              id="composer-model"
              disabled={launchpadSubmitting}
              size="composer"
              testId="composer-model-settings"
              {...modelSettingsPicker}
            />
          ) : null}

          {props.launchpadMachineChipHost
            ? createPortal(renderLaunchpadMachineChip(), props.launchpadMachineChipHost)
            : null}

          {(props.launchpad || props.thread) && backend?.launchpadOptions?.serviceTiers?.length
            ? renderFoldSlot("details", (
              <ComposerDropdown
                id="composer-service-tier"
                ariaLabel="Service tier"
                disabled={launchpadSubmitting}
                value={selectedServiceTier ?? ""}
                options={backend.launchpadOptions.serviceTiers.map((tier) => ({
                  label: tier,
                  value: tier,
                }))}
                onChange={(value) => {
                  const serviceTier = value;
                  if (props.launchpad) {
                    handleLaunchpadPatch({ serviceTier });
                    return;
                  }
                  handleThreadModelSettingsPatch({ serviceTier });
                }}
              />
            ))
            : null}

          {renderThreadWhere()}

          {controlSkillProfile || props.launchpad?.backend === "codex"
            ? renderFoldSlot("details", <CodexSkillProfileControl {...skillProfile} />)
            : null}

          {/* Plan folds with the Details controls while it is off. Once on,
              it stays in the row, so the next send's mode is never hidden. */}
          {supportsPlanMode ? renderFoldSlot(planModeEnabled ? undefined : "details", (
            <button
              type="button"
              className={`composer__toggle tooltip-target${
                planModeEnabled ? " is-active" : ""
              }`}
              aria-label="Plan mode"
              aria-pressed={planModeEnabled}
              data-tooltip="Plan mode — plan the work before making changes"
              disabled={sending}
              onClick={() => setPlanModeEnabled((current) => !current)}
            >
              <PlanIcon size={15} aria-hidden="true" />
            </button>
          )) : null}

          {props.thread && threadAutoFix ? renderFoldSlot("details", (
            <ComposerPrMenu
              thread={props.thread}
              desktopApi={props.desktopApi}
              watchMergeBuildsDefault={threadAutoFix.watchMergeBuildsDefault}
              primaryPrs={primaryWorkspacePullRequests(props.thread)}
              anchorRef={threadOptionsTriggerRef}
              openRequest={prMenuOpenRequest}
              className={`composer__toggle${threadAutoFix.stateClassName}`}
              ariaDescription={threadAutoFix.ariaDescription}
              tooltip={threadAutoFix.tooltip}
              autoFix={threadAutoFix.toggle}
            />
          )) : null}

          {localPresetLaunchpad?.agent ? renderFoldSlot("details", (
            <button className="button button--ghost composer-agent-preset-chip" disabled={launchpadSubmitting} type="button"
              onClick={() => setAgentPresetScope(localPresetLaunchpad.directoryKey)}>Agent · {localPresetLaunchpad.agent.name}</button>
          )) : null}

          {composerHasReferencePicker() ? renderFoldSlot("attach", (
            <ReferencePicker
              open={addReferenceMenuOpen}
              onClose={() => setAddReferenceMenuOpen(false)}
              directories={props.directories ?? []}
              recentFiles={recentFileReferences}
              platform={props.desktopApi?.platform}
              nativePickingDisabled={Boolean(filesystemFederationTarget)}
              remoteFilePicking={
                filesystemFederationTarget
                  ? { disabledReason: nativeFilePickerBlockedReason }
                  : undefined
              }
              onSelectDirectory={(directory) => {
                setAddReferenceMenuOpen(false);
                applyDirectoryReference(directory);
              }}
              onSelectFile={(path) => {
                setAddReferenceMenuOpen(false);
                attachFilePaths([path]);
              }}
              onPickFromDisk={
                props.desktopApi?.pickReferenceFromDisk
                  ? () => {
                      // Close before the OS dialog opens so the sheet
                      // doesn't float over a stale popover.
                      setAddReferenceMenuOpen(false);
                      void applyPickedReferencesFromDisk();
                    }
                  : undefined
              }
              onPickDirectoryFromDisk={
                props.onPickDirectoryForReference
                  ? () => {
                      setAddReferenceMenuOpen(false);
                      void applyPickedDirectoryReference();
                    }
                  : undefined
              }
              onPickFileFromDisk={
                props.desktopApi?.pickFileFromDisk
                  ? () => {
                      setAddReferenceMenuOpen(false);
                      void attachPickedFilesToTray();
                    }
                  : undefined
              }
            >
              <button
                type="button"
                className="composer__toggle tooltip-target"
                aria-label="Add reference"
                aria-haspopup="dialog"
                aria-expanded={addReferenceMenuOpen}
                // Omit the CSS tooltip while the popover is open — the
                // pseudo-element otherwise lingers over the panel.
                data-tooltip={
                  addReferenceMenuOpen
                    ? undefined
                    : "Reference a directory or file"
                }
                disabled={launchpadSubmitting}
                onClick={() => {
                  const next = !addReferenceMenuOpen;
                  setAddReferenceMenuOpen(next);
                  if (next) {
                    void refreshRecentFileReferences();
                  }
                }}
              >
                <PlusIcon size={15} aria-hidden="true" />
              </button>
            </ReferencePicker>
          ), attachFolded && addReferenceMenuOpen) : null}

          {dictationApi && (!preparingSend || dictation.phase === "idle")
            ? renderFoldSlot(dictationTier, renderDictationButton())
            : null}
          <ComposerThreadOptionsMenu
            key={composerScopeKey}
            triggerRef={threadOptionsTriggerRef}
            renderFoldedItems={renderFoldedComposerItems}
            draftText={canonicalDraft}
            agentThread={props.thread?.agentChange && !props.thread.agentChange.error
              ? props.thread.agentChange.enabled
              : Boolean(props.launchpad?.agent ?? props.thread?.agent)}
            disabled={launchpadSubmitting}
            settingsSaving={agentThreadSaving}
            existingCodexThread={
              props.thread !== undefined &&
              props.thread.source === "codex"
            }
            onAgentThreadChange={
              props.launchpad
                ? props.onUpdateLaunchpad
                  ? (agentThread) => {
                      void changeAgentThread(agentThread);
                    }
                  : undefined
                : props.thread &&
                    props.desktopApi?.setThreadAgent
                  ? (agentThread) => {
                      void changeAgentThread(agentThread);
                    }
                  : undefined
            }
            onAgentPresets={localPresetLaunchpad ? () => setAgentPresetScope(localPresetLaunchpad.directoryKey) : undefined}
            mcpInventoryAgent={mcpInventoryAgent}
            onShowMcpInventory={
              mcpInventoryAgent
                ? () => props.onShowMcpInventory?.("toolsAndAuthOnly")
                : undefined
            }
            {...(props.thread && setJobMonitorCreation
              ? {
                  jobMonitorCreation: props.thread.jobMonitorCreationEnabled ?? true,
                  activeTurnId: props.activeTurnId,
                  runningMonitorCount: props.thread.activeSubAgents?.filter(({ monitorId, status }) =>
                    monitorId.startsWith("monitor-")
                    && (status === "pending" || status === "running" || status === "blocked" || status === "cancelling")).length,
                  runningMonitorCountIncomplete: props.thread.activeSubAgentsIncomplete,
                  onShowRunningMonitors: props.onShowRunningMonitors,
                  onJobMonitorCreationChange: changeJobMonitorCreation,
                }
              : {})}
            {...(props.thread?.source === "codex"
              && props.thread.federation?.ref.target.scope !== "remote"
              && props.desktopApi?.setThreadMonitorJobSuggestions
              ? {
                  monitorJobSuggestions: props.thread.monitorJobSuggestionsEnabled
                    ?? props.monitorJobSuggestionsDefaultEnabled ?? true,
                  monitorJobSuggestionsOverridden: props.thread.monitorJobSuggestionsEnabled !== undefined,
                  onMonitorJobSuggestionsChange: (enabled: boolean | null) => {
                    void changeMonitorJobSuggestions(enabled);
                  },
                }
              : {})}
            {...(tokenMiserEnabled === true
              && ((props.launchpad && props.onUpdateLaunchpad)
                || (props.thread && props.desktopApi?.setThreadTokenMiser))
              ? {
                  tokenMiser: props.launchpad?.tokenMiserEnabled
                    ?? props.thread?.tokenMiserEnabled
                    ?? tokenMiserDefaultEnabled
                    ?? true,
                  tokenMiserOverridden:
                    (props.launchpad?.tokenMiserEnabled
                      ?? props.thread?.tokenMiserEnabled) !== undefined,
                  onTokenMiserChange: (enabled: boolean | null) => {
                    void changeTokenMiser(enabled);
                  },
                }
              : {})}
            mcpConnectionCount={props.mcpConnectionCount}
            onShowMcpAccess={props.onShowMcpAccess}
          />
          {localPresetLaunchpad && props.desktopApi && agentPresetScope === localPresetLaunchpad.directoryKey ? (
            <AgentPresetDialog key={agentPresetScope} launchpad={localPresetLaunchpad} desktopApi={props.desktopApi}
              onClose={() => setAgentPresetScope(undefined)} onApply={async (values, agentPresetId) => {
                await props.onUpdateLaunchpad?.(localPresetLaunchpad.directoryKey, {
                  agent: { name: values.name, instructions: values.instructions },
                  agentPresetId,
                  agentDraftMcpSelection: true,
                  mcpConnectionIds: values.mcpConnectionIds,
                  mcpConnectionIdsFromDefaults: false,
                }, { owner: { scope: "local" } });
              }} />
          ) : null}
        </fieldset>
      ) : null
    );
  }

  /**
   * Folders the draft @-mentions. They belong to the message, so they sit
   * above the control row rather than in it.
   */
  function renderComposerDirectoryReferences(): ReactNode {
    if (referencedDirectories.length === 0) return null;
    // Two references with one name read apart by their parent folders.
    const hints = directoryLabelHints(referencedDirectories.map((directory) => ({
      key: directory.key,
      label: directory.label,
      path: directory.path,
    })));
    return (
      <div className="composer__directory-references" role="group" aria-label="Referenced folders">
        {referencedDirectories.map((directory) => {
          const path = directory.path ?? "";
          const hint = hints.get(directory.key);
          const missing = isDirectoryMissing(directory);
          const target = { path, label: directory.label, directory, ...(hint ? { hint } : {}) };
          return (
            <button
              key={directory.key}
              aria-describedby={directoryReferenceCard.describedBy(path)}
              aria-expanded={directoryReferenceCard.isOpenFor(path)}
              aria-label={`${directory.label}${hint ? ` ${hint}` : ""}${missing ? ", folder missing" : ""}`}
              className="composer__directory-reference"
              data-missing={missing ? "" : undefined}
              type="button"
              onClick={(event) => directoryReferenceCard.toggleFromPress(target, event.currentTarget)}
              onPointerEnter={(event) => directoryReferenceCard.hoverAnchor(target, event.currentTarget)}
              onPointerLeave={directoryReferenceCard.leaveAnchor}
            >
              {missing
                ? <AlertCircleIcon size={13} aria-hidden="true" />
                : <FolderIcon size={13} aria-hidden="true" />}
              <span className="composer__directory-reference-label">
                {directory.label}
              </span>
              {hint ? (
                <>
                  {" "}
                  <span className="composer__directory-reference-hint">{hint}</span>
                </>
              ) : null}
            </button>
          );
        })}
      </div>
    );
  }

  function renderDictationButton(): ReactNode {
    return (
      <ComposerDictationButton
        phase={dictation.phase}
        label={dictationLabel}
        tooltip={dictationTooltip}
        disabled={dictation.phase === "finishing"
          || (dictation.phase === "idle" && (launchpadSubmitting || forking))}
        onClick={toggleDictation}
      />
    );
  }

  function renderComposerFooter(): ReactNode {
    const hasSetup = Boolean(props.launchpad || props.thread);
    const runSplit = composerRunSplitProps();
    // A new thread's environment is in its Where panel, not this group.
    const hasApplicationActions = Boolean(
      runSplit
      || (workspaceOpenPath && (editorApplication || terminalApplication))
      || props.integratedTerminal,
    );
    return (
      <div
        className={hasSetup ? "composer__setup" : "composer__footer"}
        data-folded-tiers={hasSetup ? composerRowFold.foldedTierCount : undefined}
        data-overflowing={hasSetup && composerRowFold.overflows ? "" : undefined}
        ref={hasSetup ? composerRowFold.rowRef : undefined}
        role={hasSetup ? "group" : undefined}
        aria-label={
          props.launchpad
            ? "New thread settings"
            : props.thread
              ? "Thread settings"
              : undefined
        }
      >
        {renderComposerToolbar()}
        {hasApplicationActions ? (
          <div className="composer__application-actions" role="group" aria-label="Composer tools" data-composer-row-group="">
            <fieldset
              className="composer__pending-controls composer__pending-controls--dim"
              disabled={preparingSend}
            >
            {workspaceOpenPath && editorApplication ? renderFoldSlot("details", (
              <ComposerApplicationButton
                application={editorApplication}
                label={editorApplication.name}
                onOpen={openWorkspaceApplication}
              />
            )) : null}
            {workspaceOpenPath && terminalApplication ? renderFoldSlot("details", (
              <ComposerApplicationButton
                application={terminalApplication}
                label={terminalApplication.name}
                onOpen={openWorkspaceApplication}
              />
            )) : null}
            </fieldset>
            {props.integratedTerminal ? (
              <ComposerTerminalToggle {...props.integratedTerminal} />
            ) : null}
            <fieldset
              className="composer__pending-controls composer__pending-controls--dim"
              disabled={preparingSend}
            >
            {runSplit ? renderFoldSlot("run", <ComposerRunSplit {...runSplit} />) : null}
            </fieldset>
          </div>
        ) : null}
        <div className="composer__actions">
          {rewoundPromptScope === composerScopeKey ? (
            <span className="composer__rewound-chip">
              <HistoryIcon size={12} />
              Rewound prompt
            </span>
          ) : null}
          <ContextWindowMoon
            autoCompaction={props.autoCompaction}
            contextWindow={props.contextWindow}
            model={selectedModelOption?.id ?? currentSettings?.model ?? props.thread?.model}
            thread={props.thread}
            onOpenUsage={props.desktopApi?.openUsageActivity
              ? () => void props.desktopApi?.openUsageActivity?.({
                provider: usageLimitProviderForBackend(props.thread?.source),
              })
              : undefined}
          />
          {/* Keep the active microphone control out of the disabled fieldset. */}
          {dictationApi && preparingSend && dictation.phase !== "idle" ? renderDictationButton() : null}
          {preparingSend ? (
            <button
              className="button button--ghost composer__cancel-preparation"
              type="button"
              onClick={cancelSendPreparation}
            >
              Cancel
            </button>
          ) : null}
          {activeTurnId ? (
            <button
              aria-busy={interrupting || undefined}
              aria-label={interrupting ? "Stopping" : "Stop"}
              className="composer__stop-button tooltip-target"
              data-testid="composer-stop-turn"
              data-tooltip={interrupting ? "Stopping…" : "Stop"}
              disabled={preparingSend || props.disabled || interrupting}
              type="button"
              onClick={() => {
                void stopTurn();
              }}
            >
              {interrupting ? (
                <PendingSpinner
                  pairing="standalone"
                  standaloneReason="The Stop button swaps its square for a bare ring; its only text is the aria-label."
                />
              ) : (
                <StopIcon size={12} aria-hidden="true" />
              )}
            </button>
          ) : null}
          {props.launchpadMaterializing && props.onCancelLaunchpadStartup ? (
            <button className="button button--ghost" type="button" disabled={props.launchpadStartupCancelling || props.launchpadStartupCancellable === false} onClick={props.onCancelLaunchpadStartup}>
              {props.launchpadStartupCancelling ? "Cancelling…" : "Cancel startup"}
            </button>
          ) : props.launchpad && props.onCancelLaunchpad ? (
            <button
              className="button button--ghost"
              disabled={launchpadSubmitting}
              type="button"
              onClick={() => {
                // Cancel empties the launchpad without losing what was typed:
                // the message is parked in the ArrowUp recovery buffer and the
                // active draft is cleared. Leaving the draft in place instead
                // would rehydrate it into the next launchpad opened for this key
                // and keep the row's orange "has-draft" marker lit.
                abandonComposerDraftSnapshot(composerScopeKey);
                props.onCancelLaunchpad?.(props.launchpad!.directoryKey);
              }}
            >
              Cancel
            </button>
          ) : null}
          <div
            className={[
              "composer__send-split",
              scheduleMenuOpen ? "composer__send-split--open" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            ref={scheduleMenuRef}
          >
            <div
              className={[
                "composer__send-split-pill",
                sendButtonDisabled ? "is-disabled" : "",
                // While the pre-send checks run this pill is the only thing
                // reporting them, so it keeps its contrast. `is-disabled`
                // would dim the spinner and its label along with the rest.
                preparingSend ? "is-preparing" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              {scheduleAffordanceVisible ? (
                <button
                  aria-expanded={scheduleMenuOpen}
                  aria-haspopup="menu"
                  ref={scheduleMenuTriggerRef}
                  aria-label={
                    props.launchpad
                      ? "Schedule thread"
                      : turnSendActionsVisible
                        ? "Send options"
                        : "Schedule message"
                  }
                  className="button composer__send-schedule-button"
                  disabled={scheduleButtonDisabled}
                  type="button"
                  onClick={() => {
                    setScheduleTick((current) => current + 1);
                    setScheduleMenuOpen((current) => !current);
                  }}
                >
                  <ChevronUpIcon size={14} />
                </button>
              ) : null}
              {scheduleToggleVisible ? (
                <button
                  aria-checked={scheduleArmed}
                  aria-label={
                    scheduleArmed
                      ? `Send later, in ${formatScheduledSendCountdown(
                          futureScheduledDraftSendAt!,
                          scheduleNow,
                        )}. Uncheck to send now.`
                      : `Send now. Check to send later, in ${formatScheduledSendCountdown(
                          futureScheduledDraftSendAt!,
                          scheduleNow,
                        )}.`
                  }
                  className={[
                    "composer__send-schedule-toggle",
                    scheduleArmed ? "is-armed" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  disabled={sendButtonDisabled}
                  role="switch"
                  type="button"
                  onClick={() => {
                    setScheduleTick((current) => current + 1);
                    setScheduleArmed((current) => !current);
                  }}
                >
                  <span
                    aria-hidden="true"
                    className="composer__send-schedule-toggle-box"
                  >
                    {scheduleArmed ? <CheckIcon size={12} /> : null}
                  </span>
                  <span className="composer__send-schedule-toggle-label">
                    in{" "}
                    {formatScheduledSendCountdown(
                      futureScheduledDraftSendAt!,
                      scheduleNow,
                    )}
                  </span>
                </button>
              ) : null}
              {/* Icon-only: the label is its accessible name and tooltip. */}
              <button
                {...submitTooltip.buttonProps}
                className="button composer__send-submit-button"
                disabled={sendButtonDisabled}
                type="submit"
              >
                {preparingSend ? (
                  <PendingSpinner pairing="paired" size="sm" />
                ) : (
                  <ArrowUpIcon aria-hidden="true" size={14} />
                )}
                <span className="composer__send-label">{steerFirst ? "Steer" : submitButtonLabel}</span>
              </button>
              {submitTooltip.tooltipNode}
            </div>
            {scheduleAffordanceVisible && scheduleMenuOpen ? (
              <div
                className={[
                  "composer__schedule-menu",
                  turnSendActionsVisible ? "composer__schedule-menu--turn" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                ref={scheduleMenuListRef}
                role="menu"
              >
                {turnSendActionsVisible ? (
                  <>
                    {/* Groups run in send order. Queue is not "now": it
                        waits for the turn, however long that runs, so it
                        can even land after a timed send below it. */}
                    <div
                      className="composer__schedule-menu-label"
                      role="presentation"
                    >
                      Now · while {turnBackendLabel} works
                    </div>
                    <ComposerSendMenuItem
                      description={
                        steerUnavailableReason
                        ?? pendingSteerReason
                        ?? "Add it at the next tool call"
                      }
                      disabled={Boolean(steerUnavailableReason ?? pendingSteerReason)}
                      label="Steer"
                      shortcut={
                        steerUnavailableReason ?? pendingSteerReason
                          ? undefined
                          : steerFirst
                            ? formatEnterShortcut()
                            // With a scheduled send armed, neither key steers.
                            : preferSteer === false ? formatModifiedEnterShortcut() : undefined
                      }
                      onSelect={() => {
                        setScheduleMenuOpen(false);
                        void submitTurn("steer", { restoreComposerFocus: true });
                      }}
                    />
                    {interruptOffered ? (
                      <ComposerSendMenuItem
                        description={
                          interruptUnavailableReason
                          ?? pendingSteerReason
                          ?? "Cut off the current response and send now"
                        }
                        disabled={Boolean(interruptUnavailableReason ?? pendingSteerReason)}
                        label="Interrupt"
                        onSelect={() => {
                          setScheduleMenuOpen(false);
                          void submitTurn("interrupt", { restoreComposerFocus: true });
                        }}
                      />
                    ) : null}
                    <div
                      className="composer__schedule-menu-separator"
                      role="separator"
                    />
                    <div
                      className="composer__schedule-menu-label"
                      role="presentation"
                    >
                      After this turn
                    </div>
                    <ComposerSendMenuItem
                      description="Behind any messages already queued"
                      label="Queue"
                      shortcut={steerFirst ? formatModifiedEnterShortcut() : formatEnterShortcut()}
                      onSelect={() => {
                        setScheduleMenuOpen(false);
                        void submitTurn("default", { restoreComposerFocus: true });
                      }}
                    />
                    <div
                      className="composer__schedule-menu-separator"
                      role="separator"
                    />
                    <div
                      className="composer__schedule-menu-label"
                      role="presentation"
                    >
                      Later
                    </div>
                  </>
                ) : null}
                {scheduledSendOptions.map((option) => {
                  const label = props.launchpad
                    ? option.label.replace(/^Send /, "Start ")
                    : option.label;
                  const onSelect = () => {
                    setScheduleMenuOpen(false);
                    if (option.rateLimitResetAt !== undefined) {
                      if (option.rateLimitResetAt <= Date.now()) return;
                      scheduleCurrentDraft(getRateLimitResetSendAt(option.rateLimitResetAt));
                    } else {
                      scheduleCurrentDraft(Date.now() + option.delayMs!);
                    }
                  };
                  return option.description ? (
                    <ComposerSendMenuItem
                      key={option.label}
                      label={label}
                      description={option.description}
                      onSelect={onSelect}
                    />
                  ) : (
                    <button
                      className="composer__schedule-menu-item"
                      key={option.label}
                      role="menuitem"
                      type="button"
                      onClick={onSelect}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  function renderComposerWorkspaceHandoff(): ReactNode {
    return handoffDialog && threadWorkspace
      ? createPortal(
          <div className="workspace-handoff-modal">
            <div
              ref={handoffDialogRef}
              aria-label={
                handoffDialog === "to-project"
                  ? "Move to Project"
                  : toNewWorktree
                    ? "Handoff to New Worktree"
                    : "Handoff to Local"
              }
              aria-modal="true"
              className="workspace-handoff-dialog"
              role="dialog"
            >
              <h2>
                {handoffDialog === "to-project"
                  ? "Move to Project"
                  : toNewWorktree
                    ? "Handoff to New Worktree"
                    : "Handoff to Local"}
              </h2>
              <p>
                {handoffDialog === "to-project"
                  ? "Continue this conversation in another Git project. Files and branches stay in their current locations."
                  : toNewWorktree
                    ? "Choose how this thread should move into a new worktree."
                    : keepLocalBranchAvailable
                      ? <>Continue this thread in the main checkout, <code>{threadWorkspace.repositoryPath}</code>.</>
                      : "Move this worktree branch back to Local. Dirty tracked and non-ignored files will be stashed and applied in Local, then the old worktree will be archived."}
              </p>
              {handoffDialog === "worktree-to-local" && keepLocalBranchAvailable ? (
                <div
                  aria-label="Handoff strategy"
                  className="workspace-handoff-dialog__strategy-list"
                  role="radiogroup"
                >
                  <button
                    aria-checked={worktreeHandoffStrategy === "keep-local-branch"}
                    className="workspace-handoff-dialog__strategy"
                    disabled={handoffSubmitting}
                    role="radio"
                    type="button"
                    onClick={() => setWorktreeHandoffStrategy("keep-local-branch")}
                  >
                    <span className="workspace-handoff-dialog__strategy-title">
                      {localCheckoutBranch && localCheckoutBranch !== sourceBranch
                        ? `Keep Local on ${localCheckoutBranch}`
                        : "Keep Local on its branch"}
                    </span>
                    <span>
                      Only the thread moves. Local stays on its branch. The worktree is
                      archived with a checkpoint of its uncommitted changes, and
                      {" "}{sourceBranch && sourceBranch !== "HEAD" ? <code>{sourceBranch}</code> : "its branch"}{" "}
                      stays where it is.
                    </span>
                  </button>
                  <button
                    aria-checked={worktreeHandoffStrategy === "move-branch"}
                    className="workspace-handoff-dialog__strategy"
                    disabled={handoffSubmitting || !sourceBranch}
                    role="radio"
                    type="button"
                    onClick={() => setWorktreeHandoffStrategy("move-branch")}
                  >
                    <span className="workspace-handoff-dialog__strategy-title">
                      {sourceBranch && sourceBranch !== "HEAD"
                        ? `Move ${sourceBranch} to Local`
                        : "Move this worktree to Local"}
                    </span>
                    <span>
                      Switch Local to the worktree&rsquo;s branch. Dirty tracked and
                      non-ignored files are stashed and applied in Local, then the
                      worktree is archived.
                    </span>
                  </button>
                </div>
              ) : null}
              {handoffDialog === "to-project" ? (
                <div className="workspace-handoff-dialog__field">
                  <label htmlFor={projectDestinationInputId}>Destination project</label>
                  <ProjectDestinationCombobox
                    id={projectDestinationInputId}
                    directories={projectDirectories}
                    disabled={handoffSubmitting}
                    error={projectDestinations.state?.error}
                    loaded={projectDestinationsLoaded}
                    remote={filesystemFederationTarget?.scope === "remote"}
                    value={projectTargetPath}
                    onChange={setProjectTargetPath}
                    onPickDirectory={props.desktopApi?.pickDirectoryFromDisk && !filesystemFederationTarget
                      ? () => {
                          void props.desktopApi!.pickDirectoryFromDisk!().then((result) => {
                            if (!result.canceled) setProjectTargetPath(result.path);
                          }).catch((error: unknown) => {
                            setHandoffError(error instanceof Error ? error.message : String(error));
                          });
                        }
                      : undefined}
                    onQueryChange={setProjectSearch}
                  />
                </div>
              ) : keepLocalBranchSelected ? null : (
                <dl className="workspace-handoff-dialog__summary">
                  <div>
                    <dt>
                      {handoffDialog === "worktree-to-local" && sourceBranch === "HEAD"
                        ? "Detached HEAD to move"
                        : (handoffDialog === "local-to-worktree" &&
                            (localHandoffStrategy === "detached-changes"
                              || localHandoffStrategy === "fresh-from-base"))
                          || (fromWorktreeToNew && localHandoffStrategy !== "move-branch")
                          ? "Current branch"
                          : "Branch to move"}
                    </dt>
                    <dd>{sourceBranch ?? "Unknown branch"}</dd>
                  </div>
                </dl>
              )}
              {toNewWorktree ? (
                <>
                  <div
                    aria-label="Handoff strategy"
                    className="workspace-handoff-dialog__strategy-list"
                    role="radiogroup"
                  >
                    <button
                      aria-checked={localHandoffStrategy === "detached-changes"}
                      className="workspace-handoff-dialog__strategy"
                      disabled={handoffSubmitting}
                      role="radio"
                      type="button"
                      onClick={() => setLocalHandoffStrategy("detached-changes")}
                    >
                      <span className="workspace-handoff-dialog__strategy-title">
                        Handoff to Detached HEAD
                      </span>
                      <span>
                        {fromWorktreeToNew
                          ? "Create a detached worktree at the current commit and move dirty non-ignored changes on top."
                          : "Keep Local on the current branch. Create a detached worktree at the current branch tip and move dirty non-ignored changes on top."}
                      </span>
                    </button>
                    <button
                      aria-checked={localHandoffStrategy === "new-branch"}
                      className="workspace-handoff-dialog__strategy"
                      disabled={handoffSubmitting}
                      role="radio"
                      type="button"
                      onClick={() => setLocalHandoffStrategy("new-branch")}
                    >
                      <span className="workspace-handoff-dialog__strategy-title">
                        Handoff to New Branch
                      </span>
                      <span>
                        {fromWorktreeToNew
                          ? "Create a named branch in the new worktree and move dirty non-ignored changes on top."
                          : "Keep Local on this branch. Create a named branch in the new worktree and move dirty non-ignored changes on top."}
                      </span>
                    </button>
                    <button
                      aria-checked={localHandoffStrategy === "move-branch"}
                      className="workspace-handoff-dialog__strategy"
                      disabled={handoffSubmitting || (fromWorktreeToNew
                        ? !sourceBranch || sourceBranch === "HEAD"
                        : branchOptions.length === 0)}
                      role="radio"
                      type="button"
                      onClick={() => setLocalHandoffStrategy("move-branch")}
                    >
                      <span className="workspace-handoff-dialog__strategy-title">
                        Handoff Current Branch
                      </span>
                      <span>
                        {fromWorktreeToNew
                          ? "Move this branch into the new worktree. The old worktree lets go of it first."
                          : "Move this branch into the new worktree, then switch this checkout to a selected branch."}
                      </span>
                    </button>
                    <button
                      aria-checked={localHandoffStrategy === "fresh-from-base"}
                      className="workspace-handoff-dialog__strategy"
                      disabled={handoffSubmitting || freshBaseOptions.length === 0}
                      role="radio"
                      type="button"
                      onClick={() => setLocalHandoffStrategy("fresh-from-base")}
                    >
                      <span className="workspace-handoff-dialog__strategy-title">
                        Start Fresh from a Branch
                      </span>
                      <span>
                        Create a new worktree from another branch, such as origin/main. Uncommitted changes stay here.
                      </span>
                    </button>
                  </div>
                  {localHandoffStrategy === "fresh-from-base" ? (
                    <>
                      <div className="workspace-handoff-dialog__field">
                        <span aria-hidden="true">Base branch</span>
                        <BranchPicker
                          ariaLabel="Base branch"
                          className="branch-picker--dialog"
                          disabled={handoffSubmitting}
                          options={freshBaseOptions}
                          value={freshBaseRef}
                          onChange={setFreshBaseRef}
                        />
                      </div>
                      <label className="workspace-handoff-dialog__field">
                        New branch name (optional)
                        <input
                          aria-label="New branch name"
                          className="workspace-handoff-dialog__text-input"
                          disabled={handoffSubmitting}
                          placeholder="Leave empty for a detached HEAD"
                          spellCheck={false}
                          type="text"
                          value={freshBranchName}
                          onChange={(event) => setFreshBranchName(event.target.value)}
                        />
                      </label>
                    </>
                  ) : null}
                  {fromWorktreeToNew && localHandoffStrategy === "move-branch" ? (
                    <div className="workspace-handoff-dialog__field">
                      <span aria-hidden="true">If another thread still uses this worktree, leave it on</span>
                      <BranchPicker
                        ariaLabel="If another thread still uses this worktree, leave it on"
                        className="branch-picker--dialog"
                        disabled={handoffSubmitting}
                        options={leaveSourceBranchOptions}
                        value={leaveSourceBranch}
                        onChange={setLeaveSourceBranch}
                      />
                    </div>
                  ) : null}
                  {handoffDialog === "local-to-worktree" && localHandoffStrategy === "move-branch" ? (
                    <div className="workspace-handoff-dialog__field">
                      <span aria-hidden="true">Leave current checkout on</span>
                      <BranchPicker
                        ariaLabel="Leave current checkout on"
                        className="branch-picker--dialog"
                        disabled={handoffSubmitting}
                        options={leaveLocalBranchOptions}
                        value={leaveLocalBranch}
                        onChange={setLeaveLocalBranch}
                      />
                    </div>
                  ) : null}
                  {localHandoffStrategy === "new-branch" ? (
                    <label className="workspace-handoff-dialog__field">
                      New branch name
                      <input
                        aria-label="New branch name"
                        className="workspace-handoff-dialog__text-input"
                        disabled={handoffSubmitting}
                        spellCheck={false}
                        type="text"
                        value={newLocalBranch}
                        onChange={(event) => setNewLocalBranch(event.target.value)}
                      />
                    </label>
                  ) : null}
                </>
              ) : null}
              {handoffDialog === "local-to-worktree" &&
              localHandoffStrategy === "move-branch" &&
              branchOptions.length === 0 ? (
                <p className="workspace-handoff-dialog__note">
                  No available local branch can be checked out before moving this branch.
                </p>
              ) : null}
              {toNewWorktree &&
              localHandoffStrategy === "detached-changes" ? (
                <p className="workspace-handoff-dialog__note">
                  The new worktree starts at the current tip of{" "}
                  {sourceBranch ?? "this branch"} and receives dirty non-ignored changes on
                  top.
                </p>
              ) : null}
              {toNewWorktree &&
              localHandoffStrategy === "new-branch" ? (
                <p className="workspace-handoff-dialog__note">
                  The new worktree creates{" "}
                  {newLocalBranch.trim() ? (
                    <code>{newLocalBranch.trim()}</code>
                  ) : (
                    "a named branch"
                  )}{" "}
                  at the current tip of {sourceBranch ?? "this branch"} and receives
                  dirty non-ignored changes on top.
                </p>
              ) : null}
              {toNewWorktree &&
              localHandoffStrategy === "fresh-from-base" ? (
                <>
                  <p className="workspace-handoff-dialog__note">
                    The new worktree starts at{" "}
                    {freshBaseRef.trim() ? <code>{freshBaseRef.trim()}</code> : "the base branch"}{" "}
                    with no changes from here.
                  </p>
                  <p className="workspace-handoff-dialog__note">
                    {!fromWorktreeToNew
                      ? "This checkout keeps its branch and its uncommitted changes."
                      // Claude and ACP thread archive keeps every worktree.
                      : props.thread?.source === "codex"
                        ? "The current worktree stays on disk with its branch and its uncommitted changes. Archiving this thread later checkpoints and removes it, unless it was created outside PwrAgent."
                        : "The current worktree stays on disk with its branch and its uncommitted changes."}
                  </p>
                </>
              ) : fromWorktreeToNew && localHandoffStrategy === "move-branch" ? (
                <p className="workspace-handoff-dialog__note">
                  The current worktree is archived with a checkpoint. If another thread still uses it, it stays on disk on the branch chosen above, and that thread keeps working there.
                </p>
              ) : fromWorktreeToNew ? (
                <p className="workspace-handoff-dialog__note">
                  The current worktree is archived with a checkpoint. Its branch stays where it is.
                </p>
              ) : null}
              {toNewWorktree && localHandoffStrategy === "fresh-from-base" ? null : keepLocalBranchSelected ? (
                <p className="workspace-handoff-dialog__note">
                  Uncommitted changes stay in the checkpoint; they are not copied into Local.
                </p>
              ) : handoffDialog !== "to-project" ? (
                <p className="workspace-handoff-dialog__note">
                  Ignored files are not moved by handoff.
                </p>
              ) : null}
              <HandoffWorktreeLockNotice disabled={handoffSubmitting} state={handoffWorktreeLock} />
              {handoffError ? (
                <p className="workspace-handoff-dialog__error">{handoffError}</p>
              ) : null}
              <div className="workspace-handoff-dialog__actions">
                <button
                  className="button button--ghost"
                  disabled={handoffSubmitting}
                  type="button"
                  onClick={() => setHandoffDialog(undefined)}
                >
                  Cancel
                </button>
                <button
                  className="button button--primary"
                  disabled={handoffDisabled}
                  type="button"
                  onClick={() => {
                    void submitHandoff();
                  }}
                >
                  {handoffSubmitting ? "Handing off..." : handoffDialog === "to-project" ? "Move" : "Handoff"}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )
      : null;
  }

  function renderComposerImageLightbox(): ReactNode {
    return expandedStripItem ? (
      <ImageLightbox
        alt={expandedStripItem.alt}
        caption={expandedStripItem.caption}
        dialogLabel={expandedStripItem.dialogLabel}
        src={expandedStripItem.src}
        position={expandedStripIndex + 1}
        total={stripLightboxItems.length}
        onClose={() => setExpandedStripItemKey(undefined)}
        onPrevious={
          previousStripItem
            ? () => setExpandedStripItemKey(previousStripItem.key)
            : undefined
        }
        onNext={
          nextStripItem
            ? () => setExpandedStripItemKey(nextStripItem.key)
            : undefined
        }
      />
    ) : null;
  }

  function renderComposerEnvironmentSetup(): ReactNode {
    return environmentSetup ? (
      <EnvironmentSetupRow
        key={environmentSetup.key}
        desktopApi={props.desktopApi}
        model={{
          ...environmentSetup,
          onDismiss: environmentSetup.onDismiss
            ? () => {
                if (
                  props.thread
                  && threadEnvFailure
                  && threadEnvFailure.environmentId === environmentSetup.environmentId
                ) {
                  threadEnvSelections.dismiss(props.thread, threadEnvFailure);
                }
                environmentSetup.onDismiss?.();
              }
            : undefined,
        }}
        onRetry={
          environmentSetupRetryId
          && props.thread
          && props.desktopApi?.setCodexThreadEnvironment
            ? () => {
                setEnvironmentSetupRetrying(true);
                void setThreadCodexEnvironment(environmentSetupRetryId).finally(() => {
                  setEnvironmentSetupRetrying(false);
                });
              }
            : undefined
        }
        retrying={environmentSetupRetrying}
      />
    ) : null;
  }

  function renderComposerView(): ReactNode {
    const reviewFromTodo = isReviewComposerOpen && Boolean(reviewConfig?.reviewTodo);
    return (
      <>
        <form
          ref={setComposerFormElement}
          className="composer"
          aria-busy={preparingSend}
          data-composer-implementation="tiptap-wysiwyg-markdown-chips"
          onSubmit={(event) => {
            event.preventDefault();
            setScheduleMenuOpen(false);
            if (isReviewComposerOpen) {
              void submitConfiguredReviewComposer();
            } else {
              void submitTurn(steerFirst ? "steer" : "default");
            }
          }}
        >
        {/* Outside the pending fieldset: a hot microphone's End voice must work
            while a send is being prepared. */}
        {nativeVoiceApi ? (
          <NativeVoiceBar api={nativeVoiceApi} threadId={nativeVoiceThreadId} />
        ) : null}
        <fieldset className="composer__pending-controls" disabled={preparingSend}>
          {/* Issue #240: removed the visible "Reply" / "New thread" /
            "Review" eyebrow that used to sit above the composer. The
            input itself carries the same name through its `aria-label`
            (the `label` prop on the inner ComposerRichInput /
            ComposerTiptapInput / ComposerTextareaInput is rendered as
            the input's `aria-label`), and the placeholder text already
            conveys the action prompt visually. Stacking another header
            above an input that already names itself was redundant
            chrome. */}

        {/* The band: every transient row between the transcript and the
            input. It is the one part of the composer allowed to give up height
            — capped, scrolling, and shrinkable — so no number of open rows can
            push the input or its toolbar off the window. See
            `composer-band-bounds.test.ts`. */}
        {renderComposerBand()}
        {/* Outside the band, which hides itself when it is empty. A bare live
            region, not role="status": several E2E specs expect the window's
            only status to be the turn's own. */}
        <span
          className="composer__queued-announcer"
          aria-live="polite"
          ref={queuedReorder.announcerRef}
        />

        {preparingImages ? (
          <p className="composer__meta" aria-live="polite">
            Preparing image attachments…
          </p>
        ) : null}
        {/* The draft stays on screen and selectable, so this line and the
            `is-readonly` fill are what tell a sighted operator why a click
            gets no caret. It sits with the other pre-send status lines,
            above the box, not inside it. */}
        {preparingSend ? (
          <p className="composer__meta" role="status">
            Preparing to send…
          </p>
        ) : null}
        {renderComposerAttachments()}

        {uploadingRemoteFileCount > 0 ? (
          <p className="composer__meta" role="status">
            Copying {uploadingRemoteFileCount === 1
              ? "1 file"
              : `${uploadingRemoteFileCount} files`} to {remoteUploadTargetLabel}.
            {" "}Send waits until {uploadingRemoteFileCount === 1 ? "it finishes" : "they finish"}.
          </p>
        ) : null}
        {failedRemoteFileUploads.map((upload) => (
          <p
            className="composer__meta composer__meta--warning"
            key={upload.id}
            role="status"
          >
            {upload.label} did not copy to {remoteUploadTargetLabel}: {upload.error}
            {" "}Retry or remove it to send.
          </p>
        ))}

        {imageAttachments.length > 0 && !imagesSupported ? (
          <p className="composer__meta composer__meta--warning" role="status">
            {imagesUnsupportedLabel} doesn&apos;t support image attachments —
            remove them or switch models before sending.
          </p>
        ) : null}

        {pdfReferencePaths.length > 0 ? (
          <p className="composer__meta" role="status">
            {props.pdfAnalysisEnabled !== false
              ? "PDF analysis is on. PwrAgent uses local PDF tools for supported Codex threads and renders bounded page images when needed, preserving visual layout with less input overhead. Turn it off in Settings > General to leave PDFs as normal local-file references."
              : "PDF analysis is off. This PDF will be sent as a normal local-file reference for the model to inspect with code or its own tools."}
          </p>
        ) : null}

        {draftHiddenSkills.length ? (
          <p className="composer__meta" role="status">
            {draftHiddenSkills.length === 1
              ? `$${draftHiddenSkills[0]} is hidden`
              : `$${draftHiddenSkills[0]} and ${draftHiddenSkills.length - 1} more are hidden`}
            {" "}on this thread by the {profileName} profile. Codex won't load {draftHiddenSkills.length === 1 ? "it" : "them"}. The text is sent as written.
          </p>
        ) : null}

        </fieldset>
        {/* One box: the input, the folders the draft mentions, and the
            control row. The review panel stands in for the input, so a
            to-do card's accent edge and arrival belong to the box. */}
        <div
          className={[
            "composer__box",
            reviewFromTodo ? "composer__box--review-from-todo" : "",
            // Two names for one animation, so each arrival restarts it.
            reviewFromTodo && reviewPanelArrival > 0
              ? `is-arriving-${reviewPanelArrival % 2 === 0 ? "even" : "odd"}`
              : "",
          ].filter(Boolean).join(" ")}
        >
        {renderLaunchpadWorkspaceBar()}
        <fieldset className="composer__pending-controls" disabled={preparingSend}>
        <div className="composer__input-wrap" ref={inputWrapRef}>
          {isReviewComposerOpen ? (
            renderComposerReviewConfig()
          ) : (
            <ComposerTiptapInput
              key={editorScopeKey}
              ref={inputRef}
              id="thread-composer"
              ariaActiveDescendant={activeAutocompleteOptionId}
              ariaControls={autocompleteListboxId}
              ariaExpanded={Boolean(autocompleteKind)}
              disabled={composerDisabled}
              readOnly={preparingSend || forking}
              label={isLaunchpad ? "New thread" : "Reply"}
              inlineHint={forkInlineHint ?? commandInlineHint}
              inlineCompletion={forkInlineCompletion}
              commandChip={commandChip}
              markdownConversion
              placeholder={composerPlaceholder}
              resolveThreadLink={(ref) => {
                const resolved = threadLinks?.resolve(ref);
                return resolved ? threadLinks?.getSnapshot(resolved) : undefined;
              }}
              selectionRequest={composerSelectionRequest}
              editorDocument={editorDocument}
              skills={props.skills}
              skillPasteScope={skillPickerScope}
              hydratePastedLinks={(text) => hydrateComposerDraft(text, props.skills, threadLinks, pullRequestLinks)}
              onEnsureSkillsLoaded={skillPickerLoadKey ? undefined : props.onEnsureSkillsLoaded}
              skillTokens={displaySkillTokens}
              hiddenSkillNames={hiddenSkillNames}
              value={draft}
              onChange={handleComposerChange}
              onPaste={handlePaste}
              onReferenceSelectionChange={() => setReferenceSelectionRevision((revision) => revision + 1)}
              onDragOver={handleDragOver}
              onDrop={handleDrop}
              onClick={handleComposerClick}
              onKeyDown={handleTiptapComposerKeyDown}
              onSkillChipPointerEnter={skillOriginCard.hoverAnchor}
              onSkillChipPointerLeave={skillOriginCard.leaveAnchor}
              onDirectoryChipPointerEnter={directoryReferenceCard.hoverAnchor}
              onDirectoryChipPointerLeave={directoryReferenceCard.leaveAnchor}
            />
          )}
          {/* One card for the picker's origin chips and the draft's `$skill`
            chips. It portals to the body, so where it sits here only decides
            that it outlives the picker. */}
          {skillOriginCard.cardNode}
          {directoryReferenceCard.cardNode}

          {renderComposerAutocomplete()}
        </div>
        </fieldset>
        {/* Outside the fieldset, which must keep the input wrap as its only
            child: in Chromium, the row arriving there in the same frame as
            an `@` pick left the input with no box. See `.composer__input-wrap`
            in app.css. The row holds no controls to disable. */}
        {isReviewComposerOpen ? null : (
          <ComposerPeekBar
            inputWrapRef={inputWrapRef}
            attachmentCount={
              imageAttachments.length
              + visibleFileAttachments.length
              + pdfPreviewReferences.length
              + remoteFileUploads.uploads.length
            }
            onExpand={focusComposerInput}
          />
        )}
        {renderComposerDirectoryReferences()}
        {renderComposerFooter()}
        </div>
        <fieldset className="composer__pending-controls" disabled={preparingSend}>
        {renderComposerWorkspaceHandoff()}
        </fieldset>
        </form>
        {fullAccessRiskDialog}
        {renderComposerImageLightbox()}
      </>
    );
  }

  return renderComposerView;
}

/** Render after the controller returns, keeping it out of JSX stack captures. */
function formatQueuedPermissionLabel(
  thread: NavigationThreadSummary | undefined,
  backend: BackendSummary | undefined,
): string | undefined {
  const queued = thread?.queuedExecutionMode;
  if (!queued) return undefined;
  if (thread.queuedNativeMode !== undefined) {
    return formatAntigravityAccessStateLabel(
      normalizeAntigravityAccessTarget({ executionMode: queued, nativeMode: thread.queuedNativeMode }),
      backend?.acp?.runtime,
    );
  }
  return queued !== thread.executionMode ? formatExecutionModeLabel(queued) : undefined;
}

function ComposerView({ render }: { render: () => ReactNode }) {
  return render();
}

/**
 * Band row explaining why sending is currently blocked (backend unavailable,
 * auth required, or offline remote machine) without pushing `.composer__box`
 * upward from below.
 */
function ComposerUnavailableRow({
  backendUnavailable,
  launchpad,
  unavailableLabel,
  unavailableReason,
  unavailableTone = "danger",
}: {
  backendUnavailable: boolean;
  launchpad: boolean;
  unavailableLabel?: string;
  unavailableReason: string | undefined;
  unavailableTone?: "danger" | "warning";
}): ReactNode {
  if (!unavailableReason && !backendUnavailable) return null;
  const label = unavailableLabel ?? (backendUnavailable ? "Backend unavailable" : "Unavailable");
  const showBackendDraftingNote = backendUnavailable && !unavailableLabel;
  const draftingNote = unavailableReason
    ? launchpad
      ? "Your draft stays here until send is available again."
      : "You can keep drafting, but send is unavailable."
    : launchpad
      ? "This backend is unavailable right now. Your draft stays here until send is available again."
      : "This thread's backend is unavailable right now. You can keep drafting, but send is unavailable.";
  const toneClass = unavailableTone === "warning"
    ? "composer__queued--warning"
    : unavailableReason
      ? "composer__queued--failed"
      : "";

  return (
    <div
      className={[
        "composer__queued",
        "composer__queued--unavailable",
        toneClass,
      ].filter(Boolean).join(" ")}
      role={unavailableTone === "warning" ? "status" : "group"}
      aria-label={label}
    >
      <div className="composer__queued-copy">
        <span className="composer__queued-label">{label}</span>
        {unavailableReason ? (
          <span className="composer__queued-text composer__queued-text--wrap">
            {unavailableReason}
          </span>
        ) : null}
        {showBackendDraftingNote ? (
          <span
            className={
              unavailableReason
                ? "composer__queued-note"
                : "composer__queued-text composer__queued-text--wrap"
            }
          >
            {draftingNote}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function formatComposerUnavailableModelError(
  message: string | undefined,
  providerLabel: string | undefined,
  hasContext: boolean,
): string | undefined {
  const parsed = parseUnavailableModelError(message);
  if (!parsed) return message;
  return formatUnavailableModelRecoveryPrompt({
    model: parsed.model,
    providerLabel: providerLabel ?? parsed.backend ?? "this provider",
    hasContext,
  });
}

function ComposerUnavailableModelRow({
  model,
  providerLabel,
}: {
  model: string | undefined;
  providerLabel: string | undefined;
}): ReactNode {
  if (!model) return null;
  const provider = providerLabel ?? "this provider";
  return (
    <div
      className="composer__queued composer__queued--unavailable composer__queued--failed"
      role="group"
      aria-label="Model unavailable"
    >
      <div className="composer__queued-copy">
        <span className="composer__queued-label">Model unavailable</span>
        <span className="composer__queued-text composer__queued-text--wrap">
          {`Model "${model}" is not available for ${provider}. Choose a new model below to continue.`}
        </span>
        <span className="composer__queued-note">
          {UNAVAILABLE_MODEL_SWITCH_COST_NOTE}
        </span>
      </div>
    </div>
  );
}

/**
 * Band row for an Agent promotion/removal queued behind an active turn,
 * paired with `Permissions queued` above `.composer__box`.
 */
function ComposerQueuedAgentRow({
  agentChange,
  canCancel,
  cancelling,
  onCancel,
}: {
  agentChange: NavigationThreadSummary["agentChange"];
  canCancel: boolean;
  cancelling: boolean;
  onCancel: () => void;
}): ReactNode {
  if (!agentChange || agentChange.error) return null;
  return (
    <div
      className="composer__queued composer__queued--permissions"
      role="group"
      aria-label="Queued Agent change"
    >
      <div className="composer__queued-copy">
        <span className="composer__queued-label">Agent queued</span>
        <span
          className="composer__queued-text composer__queued-text--wrap"
          role="status"
        >
          {formatAgentChangeStatus(agentChange)}
        </span>
      </div>
      {canCancel ? (
        <div className="composer__queued-actions">
          <button
            className="composer__secondary-action"
            disabled={cancelling}
            type="button"
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * One row of the send menu: a name, the clause saying what it does (or why
 * it can't), and the shortcut that does the same thing. An unavailable row
 * stays readable and hoverable with `aria-disabled`, since its description
 * is the answer to "why can't I?". useMenuNavigation's arrow walk skips it.
 */
function ComposerSendMenuItem({
  description,
  disabled = false,
  label,
  shortcut,
  onSelect,
}: {
  description: string;
  disabled?: boolean;
  label: string;
  shortcut?: string;
  onSelect: () => void;
}) {
  return (
    <button
      aria-disabled={disabled || undefined}
      className="composer__schedule-menu-item composer__schedule-menu-item--described"
      role="menuitem"
      type="button"
      onClick={() => {
        if (!disabled) onSelect();
      }}
    >
      <span className="composer__schedule-menu-item-body">
        <span>{label}</span>
        <span className="composer__schedule-menu-item-description">
          {description}
        </span>
      </span>
      {shortcut ? (
        <span aria-hidden="true" className="composer__schedule-menu-item-shortcut">
          {shortcut}
        </span>
      ) : null}
    </button>
  );
}

/**
 * Names the thread a sub-thread launchpad will start under, beside the input
 * it describes. The parent title opens the parent; × keeps the draft and
 * drops the link, so the launchpad starts an ordinary thread.
 */
function SubthreadSourceRow({
  parentTitle,
  onSelectParent,
  onDetach,
}: {
  parentTitle: string;
  onSelectParent?: () => void;
  onDetach?: () => void;
}) {
  const { show, showAfterDelay, hide, visible, tooltipId, tooltipNode } =
    useViewportTooltip({ className: "viewport-tooltip" });
  const detachTooltip = "Start as a regular thread";
  return (
    <div className="composer__subthread-source" role="group" aria-label="Sub-thread source">
      <SubthreadIcon className="composer__subthread-source-icon" size={14} />
      <span className="composer__subthread-source-label">Sub-thread of</span>
      {onSelectParent ? (
        <button
          aria-label={`Open ${parentTitle}`}
          className="composer__subthread-source-parent"
          title={parentTitle}
          type="button"
          onClick={onSelectParent}
        >
          {parentTitle}
        </button>
      ) : (
        <span className="composer__subthread-source-parent" title={parentTitle}>
          {parentTitle}
        </span>
      )}
      <span className="composer__subthread-source-meta">· no history</span>
      {onDetach ? (
        <button
          aria-describedby={visible ? tooltipId : undefined}
          aria-label={`Detach from ${parentTitle}`}
          className="composer__subthread-source-detach"
          type="button"
          onBlur={hide}
          onClick={() => {
            hide();
            onDetach();
          }}
          onFocus={(event) => show(event.currentTarget, detachTooltip)}
          onMouseEnter={(event) => showAfterDelay(event.currentTarget, detachTooltip)}
          onMouseLeave={hide}
        >
          <CloseIcon size={14} />
        </button>
      ) : null}
      {tooltipNode}
    </div>
  );
}

function uploadPercent(upload: RemoteFileUpload): number | undefined {
  if (!upload.totalBytes) {
    return upload.totalBytes === 0 ? 100 : undefined;
  }
  return Math.min(100, Math.floor((upload.sentBytes / upload.totalBytes) * 100));
}

/**
 * A tray pill for a file still on its way to a remote thread's owner. It
 * becomes an ordinary file pill, pointing at the owner's copy, once the copy
 * lands. A failed copy keeps its pill so the operator can retry or remove it.
 */
function RemoteFileUploadPill({
  onRemove,
  onRetry,
  targetLabel,
  upload,
}: {
  onRemove: () => void;
  onRetry: () => void;
  targetLabel: string;
  upload: RemoteFileUpload;
}) {
  const { show, showAfterDelay, hide, update, visible, tooltipId, tooltipNode } =
    useViewportTooltip({
      className: "viewport-tooltip composer__attachment-tooltip",
    });
  const failed = upload.status === "failed";
  const percent = uploadPercent(upload);
  const content = failed
    ? `Did not copy to ${targetLabel}: ${upload.error ?? "unknown error"}`
    : upload.totalBytes !== undefined
      ? `Copying to ${targetLabel} · ${formatByteCount(upload.sentBytes)} of ${formatByteCount(upload.totalBytes)}`
      : `Copying to ${targetLabel}`;
  // An open tooltip follows the transfer instead of freezing at hover time.
  useEffect(() => {
    if (visible) update(content);
  }, [content, update, visible]);

  return (
    <span
      className={[
        "composer__file-attachment",
        "composer__file-upload",
        failed ? "composer__file-upload--failed" : "",
      ].filter(Boolean).join(" ")}
      tabIndex={0}
      aria-describedby={visible ? tooltipId : undefined}
      onMouseEnter={(event) => showAfterDelay(event.currentTarget, content)}
      onMouseLeave={hide}
      onFocus={(event) => show(event.currentTarget, content)}
      onBlur={hide}
    >
      {failed ? (
        <FileCodeIcon size={13} aria-hidden="true" />
      ) : percent === undefined ? (
        <PendingSpinner
          pairing="standalone"
          size="sm"
          standaloneReason="With no percent yet, the ring sits beside the file name; the copy state is only in the tooltip."
        />
      ) : (
        <svg
          aria-hidden="true"
          className="composer__file-upload-ring"
          height="13"
          viewBox="0 0 16 16"
          width="13"
        >
          <circle className="composer__file-upload-ring-track" cx="8" cy="8" r="6" />
          <circle
            className="composer__file-upload-ring-fill"
            cx="8"
            cy="8"
            pathLength="100"
            r="6"
            strokeDasharray={`${percent} 100`}
          />
        </svg>
      )}
      <span className="composer__file-attachment-label">{upload.label}</span>
      {failed ? (
        <button
          className="composer__file-upload-retry"
          type="button"
          onClick={onRetry}
        >
          Retry
        </button>
      ) : percent === undefined ? null : (
        <span className="composer__file-upload-percent">{percent}%</span>
      )}
      <button
        aria-label={
          failed ? `Remove ${upload.label}` : `Cancel copying ${upload.label}`
        }
        className="composer__file-attachment-remove"
        type="button"
        onClick={onRemove}
      >
        <CloseIcon size={12} aria-hidden="true" />
      </button>
      {tooltipNode}
    </span>
  );
}

function AttachmentTooltip({
  children,
  className,
  machineLabel,
  path,
}: {
  children: ReactNode;
  className: string;
  /** Names the remote owner whose disk holds `path`. */
  machineLabel?: string;
  path: string;
}) {
  const { show, showAfterDelay, hide, visible, tooltipId, tooltipNode } =
    useViewportTooltip({
      className: "viewport-tooltip composer__attachment-tooltip",
    });
  // This machine's home directory says nothing about the owner's, so a
  // remote path is shown in full.
  const content = machineLabel
    ? `On ${machineLabel}: ${path}`
    : buildFileReferenceTooltip(path);

  return (
    <span
      className={className}
      tabIndex={0}
      aria-describedby={visible ? tooltipId : undefined}
      onMouseEnter={(event) => showAfterDelay(event.currentTarget, content)}
      onMouseLeave={hide}
      onFocus={(event) => show(event.currentTarget, content)}
      onBlur={hide}
    >
      {children}
      {tooltipNode}
    </span>
  );
}

function ContextWindowMoon({
  autoCompaction,
  contextWindow: reportedContextWindow,
  model,
  thread,
  onOpenUsage,
}: {
  autoCompaction?: ThreadAutoCompactionStatus;
  contextWindow?: ThreadContextWindowState;
  /** The thread's model, matched against auto-compaction rules. */
  model?: string;
  thread?: NavigationThreadSummary;
  /** Opens Usage Activity; the moon is a button only when this is given. */
  onOpenUsage?: () => void;
}) {
  const { show, update, hide, visible, tooltipNode, tooltipId } = useViewportTooltip({
    className: "context-usage-card",
  });
  // The card's copy depends on availability, not the callback identity.
  const opensUsage = Boolean(onOpenUsage);
  const moonStyle = useContextMoonStyle();
  const effectiveRules = useEffectiveAutoCompactionRules();
  const backend = thread?.source;
  const ownedElsewhere = Boolean(thread?.federation?.ref || readRendererFederationTarget());
  // A rule's budget, when one matches, is the window the moon measures.
  const measured = useMemo(
    () => reportedContextWindow
      ? applyContextWindowBudget({ contextWindow: reportedContextWindow, effectiveRules, backend, model, ownedElsewhere })
      : undefined,
    [backend, effectiveRules, model, ownedElsewhere, reportedContextWindow],
  );
  const awaitingContextUsage = autoCompaction?.phase === "verifying";
  const contextWindow = awaitingContextUsage ? undefined : measured?.contextWindow;
  const budget = measured?.budget;
  const moonFace = contextWindow ? contextWindowMoonFace(contextWindow.usedPercent, moonStyle) : undefined;
  const card = useMemo(() => contextWindow || awaitingContextUsage ? (
    <ContextWindowUsageCard
      autoCompaction={autoCompaction}
      budget={budget}
      contextWindow={contextWindow}
      critical={moonFace?.critical ?? false}
      opensUsage={opensUsage}
      phaseLabel={moonFace?.phaseLabel}
    />
  ) : undefined, [awaitingContextUsage, autoCompaction, budget, contextWindow, moonFace?.critical, moonFace?.phaseLabel, opensUsage]);

  // Token-usage notifications keep streaming while a turn runs; push the
  // fresh numbers into an already-open card instead of freezing it at
  // hover-time values. If the context state disappears (thread switch),
  // drop the card so it can't reappear at stale coordinates.
  useEffect(() => {
    if (!card) {
      recordRendererUpdate(RendererUpdateEvent.contextCardClear, tooltipId);
      hide();
      return;
    }
    if (!visible) {
      return;
    }
    recordRendererUpdate(RendererUpdateEvent.contextCardRefresh, tooltipId);
    update(card);
  }, [card, hide, tooltipId, update, visible]);

  if (!card) {
    return null;
  }

  const percentLabel = contextWindow ? `${Math.round(contextWindow.usedPercent)}%` : undefined;
  const tokenLabel = contextWindow
    ? `${formatCompactNumber(contextWindow.totalTokens)}/${formatCompactNumber(contextWindow.modelContextWindow)}`
    : undefined;
  const compacting = isAutoCompactionActive(autoCompaction);
  const label = awaitingContextUsage
    ? "Context usage pending"
    : budget
      ? `Context budget ${percentLabel} full, ${tokenLabel} tokens, compacts at ${formatCompactNumber(budget.triggerTokens)}, ${compacting ? "compacting" : moonFace?.phaseLabel}`
      : `Context window ${percentLabel} full, ${tokenLabel} tokens, ${moonFace?.phaseLabel}`;
  const moonClassName = compacting ? " context-window-moon--compacting" : "";
  const face = (
    <>
      {moonFace ? (
        <span
          aria-hidden="true"
          className={`context-window-moon__sprite context-window-moon__sprite--${moonFace.phaseKind}`}
        >
          <span className="context-window-moon__disc">
            <svg
              className="context-window-moon__shadow"
              focusable="false"
              preserveAspectRatio="none"
              viewBox="-1 -1 2 2"
            >
              <path d={moonFace.path} />
            </svg>
          </span>
        </span>
      ) : null}
      {percentLabel ? <span className="context-window-moon__label">{percentLabel}</span> : <span>Pending</span>}
      {tooltipNode}
    </>
  );

  // Account limits and spend live in Usage Activity; the moon is the nearest
  // usage signal in a thread, so it opens that window when it can.
  return onOpenUsage ? (
    <button
      aria-label={label}
      aria-describedby={visible ? tooltipId : undefined}
      className={`context-window-moon context-window-moon--button${moonClassName}`}
      type="button"
      onBlur={hide}
      onClick={() => {
        hide();
        onOpenUsage();
      }}
      onFocus={(event) => show(event.currentTarget, card)}
      onMouseEnter={(event) => show(event.currentTarget, card)}
      onMouseLeave={hide}
    >
      {face}
    </button>
  ) : (
    <div
      aria-label={label}
      aria-describedby={visible ? tooltipId : undefined}
      className={`context-window-moon${moonClassName}`}
      role="img"
      tabIndex={0}
      onBlur={hide}
      onFocus={(event) => show(event.currentTarget, card)}
      onMouseEnter={(event) => show(event.currentTarget, card)}
      onMouseLeave={hide}
    >
      {face}
    </div>
  );
}

function ContextWindowUsageCard({
  autoCompaction,
  budget,
  contextWindow,
  critical,
  opensUsage,
  phaseLabel,
}: {
  autoCompaction?: ThreadAutoCompactionStatus;
  budget?: ContextWindowBudget;
  contextWindow?: ThreadContextWindowState;
  critical: boolean;
  opensUsage?: boolean;
  phaseLabel?: string;
}) {
  const statusLine = autoCompactionStatusLine(autoCompaction, formatCompactNumber);
  if (!contextWindow) {
    return (
      <>
        <div className="context-usage-card__header">
          <span className="context-usage-card__eyebrow">Context usage</span>
          <span className="context-usage-card__phase">Pending</span>
        </div>
        <div className="context-usage-card__status">{statusLine}</div>
      </>
    );
  }
  const usedPercent = Math.max(0, Math.min(100, contextWindow.usedPercent));
  const hasBreakdown =
    typeof contextWindow.inputTokens === "number"
    || typeof contextWindow.cachedInputTokens === "number"
    || typeof contextWindow.outputTokens === "number"
    || typeof contextWindow.reasoningOutputTokens === "number";

  return (
    <>
      <div className="context-usage-card__header">
        <span className="context-usage-card__eyebrow">{budget ? "Context budget" : "Context window"}</span>
        <span className="context-usage-card__phase">{phaseLabel}</span>
      </div>
      <div className="context-usage-card__headline">
        <span className="context-usage-card__percent">
          {Math.round(usedPercent)}% full
        </span>
        {budget ? (
          <span className="context-usage-card__remaining">
            {budget.tokensToTrigger > 0
              ? `${formatCompactNumber(budget.tokensToTrigger)} to compaction`
              : `past ${budget.compactAtPercent}%`}
          </span>
        ) : typeof contextWindow.remainingTokens === "number" ? (
          <span className="context-usage-card__remaining">
            {formatCompactNumber(contextWindow.remainingTokens)} left
          </span>
        ) : null}
      </div>
      <div aria-hidden="true" className="context-usage-card__meter">
        <span
          className={
            critical
              ? "context-usage-card__meter-fill context-usage-card__meter-fill--critical"
              : "context-usage-card__meter-fill"
          }
          style={{ width: `${usedPercent}%` }}
        />
        {budget ? (
          <span
            className="context-usage-card__meter-mark"
            style={{ left: `${budget.compactAtPercent}%` }}
          />
        ) : null}
      </div>
      <div className="context-usage-card__caption">
        {`${formatCompactNumber(contextWindow.totalTokens)} of ${formatCompactNumber(
          contextWindow.modelContextWindow
        )} ${budget ? "budget" : "tokens"}`}
      </div>
      {budget ? (
        <div className="context-usage-card__budget">
          <ContextUsageRow
            label="Compacts at"
            value={`${formatCompactNumber(budget.triggerTokens)} · ${budget.compactAtPercent}%`}
          />
          {budget.reportedContextWindow !== budget.effectiveContextWindow ? (
            <ContextUsageRow
              label="Model window"
              value={formatCompactNumber(budget.reportedContextWindow)}
            />
          ) : null}
        </div>
      ) : null}
      {statusLine ? (
        <div className="context-usage-card__status">{statusLine}</div>
      ) : null}
      {hasBreakdown ? (
        <div className="context-usage-card__section">
          <span className="context-usage-card__section-title">Current request</span>
          {typeof contextWindow.inputTokens === "number" ? (
            <ContextUsageRow
              label="Input"
              value={formatCompactNumber(contextWindow.inputTokens)}
            />
          ) : null}
          {typeof contextWindow.cachedInputTokens === "number" ? (
            <ContextUsageCacheMeter
              cachedTokens={contextWindow.cachedInputTokens}
              inputTokens={contextWindow.inputTokens}
            />
          ) : null}
          {typeof contextWindow.outputTokens === "number" ? (
            <ContextUsageRow
              label="Output"
              value={formatCompactNumber(contextWindow.outputTokens)}
            />
          ) : null}
          {typeof contextWindow.reasoningOutputTokens === "number" ? (
            <ContextUsageRow
              label="Reasoning"
              value={formatCompactNumber(contextWindow.reasoningOutputTokens)}
            />
          ) : null}
        </div>
      ) : null}
      {typeof contextWindow.cumulativeTotalTokens === "number" || contextWindow.cost ? (
        <div className="context-usage-card__section">
          <span className="context-usage-card__section-title">Session total</span>
          {typeof contextWindow.cumulativeTotalTokens === "number" ? (
            <ContextUsageRow
              label="Tokens"
              value={formatCompactNumber(contextWindow.cumulativeTotalTokens)}
            />
          ) : null}
          {typeof contextWindow.cumulativeCachedInputTokens === "number" ? (
            <ContextUsageCacheMeter
              cachedTokens={contextWindow.cumulativeCachedInputTokens}
              inputTokens={contextWindow.cumulativeInputTokens}
            />
          ) : null}
          {typeof contextWindow.cumulativeOutputTokens === "number" ? (
            <ContextUsageRow
              label="Output"
              value={formatCompactNumber(contextWindow.cumulativeOutputTokens)}
            />
          ) : null}
          {typeof contextWindow.cumulativeReasoningOutputTokens === "number" ? (
            <ContextUsageRow
              label="Reasoning"
              value={formatCompactNumber(contextWindow.cumulativeReasoningOutputTokens)}
            />
          ) : null}
          {contextWindow.cost ? (
            <ContextUsageRow
              label="Cost"
              value={formatContextUsageCost(contextWindow.cost)}
            />
          ) : null}
        </div>
      ) : null}
      {opensUsage ? (
        <div className="context-usage-card__hint">
          Click for account limits and spend in Usage Activity
        </div>
      ) : null}
    </>
  );
}

function formatContextUsageCost(cost: { amount: number; currency: string }): string {
  const formattedAmount =
    cost.amount >= 0.1
      ? cost.amount.toFixed(2)
      : (() => {
          const precise = cost.amount.toFixed(3);
          return precise.endsWith("0") ? cost.amount.toFixed(2) : precise;
        })();
  return cost.currency.toUpperCase() === "USD"
    ? `$${formattedAmount}`
    : `${formattedAmount} ${cost.currency}`;
}

function ContextUsageRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="context-usage-card__row">
      <span className="context-usage-card__row-label">{label}</span>
      <span className="context-usage-card__row-value">{value}</span>
    </div>
  );
}

function ContextUsageCacheMeter({
  cachedTokens,
  inputTokens,
}: {
  cachedTokens: number;
  inputTokens: number | undefined;
}) {
  if (typeof inputTokens !== "number" || inputTokens <= 0) {
    return <ContextUsageRow label="Cached" value={formatCompactNumber(cachedTokens)} />;
  }

  const percent = Math.max(0, Math.min(100, (cachedTokens / inputTokens) * 100));
  return (
    <div className="context-usage-card__cache">
      <span aria-hidden="true" className="context-usage-card__cache-meter">
        <span
          className="context-usage-card__cache-fill"
          style={{ width: `${percent}%` }}
        />
      </span>
      <span className="context-usage-card__cache-label">
        {formatCompactNumber(cachedTokens)} cached ({formatPercent(percent)})
      </span>
    </div>
  );
}

function formatPercent(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}%` : `${rounded.toFixed(1)}%`;
}

function formatCompactNumber(value: number): string {
  if (value >= 1_000_000) {
    return `${Math.round(value / 100_000) / 10}M`;
  }

  if (value >= 1_000) {
    return `${Math.round(value / 100) / 10}k`;
  }

  return String(Math.round(value));
}

/**
 * Small, fast, non-cryptographic 53-bit hash (cyrb53) over an image data URL.
 * Used only to bucket like-sized attachments for in-memory de-duplication; it
 * is never persisted or sent, and hash collisions are resolved by an exact
 * data-URL comparison, so a weak hash is safe here.
 */
function hashImageDataUrl(value: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * Split a freshly-normalized batch into genuinely new attachments versus exact
 * duplicates of something already attached (or of an earlier item in the same
 * batch). A mismatched `size` rules out most pairs up front via the signature
 * prefix; only same-size candidates land in the same bucket, where an exact
 * data-URL compare confirms the match so two distinct same-size images are
 * never wrongly merged on a hash collision.
 */
function partitionNewImageAttachments(
  existing: ComposerImageAttachment[],
  incoming: ComposerImageAttachment[],
  signatureFor: (attachment: ComposerImageAttachment) => string,
): { unique: ComposerImageAttachment[]; duplicateCount: number } {
  const seen = new Map<string, string[]>();
  const remember = (attachment: ComposerImageAttachment): void => {
    const signature = signatureFor(attachment);
    const urls = seen.get(signature);
    if (urls) {
      urls.push(attachment.url);
    } else {
      seen.set(signature, [attachment.url]);
    }
  };
  for (const attachment of existing) {
    remember(attachment);
  }
  const unique: ComposerImageAttachment[] = [];
  let duplicateCount = 0;
  for (const attachment of incoming) {
    if (seen.get(signatureFor(attachment))?.includes(attachment.url)) {
      duplicateCount += 1;
      continue;
    }
    unique.push(attachment);
    remember(attachment);
  }
  return { unique, duplicateCount };
}

function formatImageDimensions(
  width: number | undefined,
  height: number | undefined,
): string | undefined {
  if (
    !width ||
    !height ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return undefined;
  }
  return `${Math.round(width)}×${Math.round(height)}`;
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) {
    return "Unknown size";
  }

  if (size < 1024) {
    return `${size} B`;
  }

  if (size < 1024 * 1024) {
    return `${Math.round(size / 1024)} KB`;
  }

  const mib = size / (1024 * 1024);
  if (mib < 10) {
    return `${Number(mib.toFixed(1))} MB`;
  }

  return `${Math.round(mib)} MB`;
}

function formatLaunchpadWorkspaceLabel(
  launchpad?: NavigationLaunchpadDraft,
  directory?: NavigationDirectorySummary
): string | undefined {
  if (!launchpad) {
    return undefined;
  }

  if (launchpad.workMode === "worktree") {
    return "New worktree";
  }

  if (isSameWorktreeSubthreadLaunchpad(launchpad.directoryKey)) {
    return "Same worktree";
  }

  if (directory?.kind === "workspace") {
    return "Workspace";
  }

  return directory?.gitStatus?.currentBranch
    ? `Local (${directory.gitStatus.currentBranch})`
    : "Local";
}

function buildLaunchpadWorkspaceOptions(
  launchpad: NavigationLaunchpadDraft,
  directory?: NavigationDirectorySummary
): Array<{ value: NavigationLaunchpadDraft["workMode"]; label: string }> {
  const localLabel = formatLaunchpadWorkspaceLabel(
    { ...launchpad, workMode: "local" },
    directory
  );
  if (isSameWorktreeSubthreadLaunchpad(launchpad.directoryKey)) {
    return [{ value: "local", label: localLabel ?? "Same worktree" }];
  }

  const canCreateWorktree = Boolean(
    directory?.gitStatus?.worktreeCreationAvailable !== false &&
      directory?.path &&
      directory.kind === "directory" &&
      (directory.gitStatus?.worktreeCreationAvailable === true ||
        directory.gitStatus?.currentBranch ||
        (directory.gitStatus?.branches?.length ?? 0) > 0 ||
        // A sub-thread launchpad, detached or not, was opened from a thread
        // whose project offered one; detaching keeps its settings.
        (launchpad.workMode === "worktree" &&
          (Boolean(launchpad.parentThreadId)
            || isSubthreadLaunchpadKey(launchpad.directoryKey))))
  );
  const options: Array<{ value: NavigationLaunchpadDraft["workMode"]; label: string }> = [
    { value: "local", label: localLabel ?? "Local" },
  ];

  if (canCreateWorktree) {
    options.push({ value: "worktree", label: "New worktree" });
  }

  return options;
}

/**
 * The fresh-worktree base the handoff dialog selects first: the remote copy of
 * the default branch when it is listed, since it is usually the newest.
 */
function pickFreshHandoffBaseRef(
  options: LaunchpadBranchOption[],
  directory?: NavigationDirectorySummary,
): string {
  const names = new Set(options.map((option) => option.name));
  const defaultBranch = normalizeSelectableLaunchpadBranch(directory?.gitStatus?.defaultBranch);
  for (const candidate of defaultBranch ? [`origin/${defaultBranch}`, defaultBranch] : []) {
    if (names.has(candidate)) return candidate;
  }
  return options.find((option) => option.isDefault)?.name ?? options[0]?.name ?? "";
}

/**
 * Single renderer source of truth for workspace-opening commands in the
 * thread composer. VS Code, terminal, and environment Run must all use this
 * value so Worktree threads launch from worktreePath and Local threads launch
 * from path.
 */
function getComposerWorkspaceOpenPath(params: {
  directory?: NavigationDirectorySummary;
  launchpad?: NavigationLaunchpadDraft;
  threadWorkspace?: ThreadWorkspace;
}): string | undefined {
  if (params.launchpad) {
    return undefined;
  }

  return params.threadWorkspace?.sourcePath ?? params.directory?.path;
}

function buildHandoffBranchSuggestion(sourceBranch: string | undefined): string {
  const normalizedSource = sourceBranch
    ?.replace(/^refs\/heads\//, "")
    .trim()
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^-+|-+$/g, "");
  const branchSlug =
    normalizedSource && normalizedSource !== "HEAD" ? normalizedSource : "detached";
  return `pwragent/${branchSlug}-handoff`;
}

function getLeaveLocalBranchOptions(params: {
  currentBranch?: string;
  directory?: NavigationDirectorySummary;
}): string[] {
  const currentBranch = params.currentBranch?.trim();
  const explicitHandoffBranches = params.directory?.gitStatus?.handoffBranches;
  const branches = explicitHandoffBranches ?? params.directory?.gitStatus?.branches ?? [];
  const candidates = branches.filter(
    (branch) => branch && branch !== "HEAD" && branch !== currentBranch
  );
  const defaultBranch = params.directory?.gitStatus?.defaultBranch;
  const preferred =
    defaultBranch && candidates.includes(defaultBranch)
      ? defaultBranch
      : ["main", "master", "develop", "trunk"].find((branch) =>
          candidates.includes(branch)
        );
  const ordered = preferred
    ? [preferred, ...candidates.filter((branch) => branch !== preferred)]
    : candidates;

  return ["HEAD", ...new Set(ordered)];
}

/**
 * Options for "leave old worktree on" when the current branch moves out of a
 * worktree another thread still uses: Detached HEAD first (the default), then
 * the branches that worktree was on before, then every other free branch.
 */
function buildLeaveSourceWorktreeBranchPickerOptions(params: {
  currentBranch?: string;
  directory?: NavigationDirectorySummary;
  recentBranches?: string[];
}): LaunchpadBranchOption[] {
  const [detached, ...rest] = buildLeaveLocalBranchPickerOptions(params);
  const byName = new Map(rest.map((option) => [option.name, option]));
  const recent = (params.recentBranches ?? [])
    .filter((name) => name && name !== "HEAD" && name !== params.currentBranch?.trim());
  const recentNames = new Set(recent);
  return [
    ...(detached ? [detached] : []),
    ...recent.map((name) => ({ ...(byName.get(name) ?? { name }), pinned: true, previous: true })),
    ...rest.filter((option) => !recentNames.has(option.name)),
  ];
}

/**
 * Options for the handoff dialog's "leave current checkout on" picker.
 *
 * `getLeaveLocalBranchOptions` decides *which* refs are offered — it already
 * drops the branch being moved and (via `handoffBranches`) anything another
 * worktree holds. This only enriches those names with the recency and
 * default-branch metadata the picker renders, so the two stay in sync.
 *
 * The leading `"HEAD"` sentinel is a checkout state rather than a branch, so
 * it carries a display label and stays pinned above the recency list.
 */
function buildLeaveLocalBranchPickerOptions(params: {
  currentBranch?: string;
  directory?: NavigationDirectorySummary;
}): LaunchpadBranchOption[] {
  const details = params.directory?.gitStatus?.branchDetails ?? [];
  const detailByName = new Map(details.map((detail) => [detail.name, detail]));
  const defaultBranch = params.directory?.gitStatus?.defaultBranch;
  return getLeaveLocalBranchOptions(params).map((name) => {
    if (name === "HEAD") {
      return { name, label: "Detached HEAD", pinned: true };
    }
    const detail = detailByName.get(name);
    return {
      name,
      lastCommitAt: detail?.lastCommitAt,
      // Only reachable on the `branches` fallback path — `handoffBranches`
      // has already filtered in-use branches out.
      inUse: detail?.inUse,
      isDefault: defaultBranch ? name === defaultBranch : false,
    };
  });
}
