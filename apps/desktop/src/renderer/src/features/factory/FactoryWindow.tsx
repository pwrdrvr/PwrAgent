import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FactoryUiCommand, FactoryUiCommandResult } from "@pwragent/shared/contracts/factory-tools";
import type { FactoryReviewCoverageUpdatedNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  OperatorFocusFactoryQueueSummary,
  OperatorFocusSnapshot,
} from "@pwragent/shared/contracts/star-map-tools";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { threadTodoActionProject, type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { FactoryContinuationControlAction } from "@pwragent/shared/factory-continuation";
import type {
  FactoryFederationRepositoryPolicySummary,
  FactoryViewerSetPeerAutopilotModeRequest,
  FactoryViewerSetRefineryHostRequest,
} from "@pwragent/shared/factory-refinery";
import {
  canonicalRepositoryKeyFromOrigin,
  canonicalRepositoryKeyFromPrUrl,
  normalizeCanonicalRepositoryKey,
} from "@pwragent/shared/factory-federation";
import {
  partitionThreadTodosByStaleness,
  type ThreadTodoStalenessPrSummary,
  type ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";
import { buildThreadIdentityKey, resolvePullRequestIdentity, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type {
  FactoryAutopilotCommand,
  FactoryAutopilotProjectSnapshot,
  FactoryLocalProjectPolicy,
  FactoryPrImportPolicy,
} from "@pwragent/shared/factory-autopilot";
import {
  factoryInventorySyncInputs,
  type FactoryRemotePullRequest,
  type FactoryRemotePrSearchRequest,
  type FactoryRemotePrSearchResult,
  type FactoryRemotePrSearchRow,
} from "@pwragent/shared/factory-projection";
import type { FactoryDeliveryLoopCommand, FactoryDeliveryLoopSnapshot } from "@pwragent/shared/factory-delivery-loop";
import {
  DEFAULT_FACTORY_QUEUE_SNOOZE_MS,
  factoryQueueSnoozeKey,
  isFactoryQueueSnoozeActive,
  normalizeFactoryQueueSnoozeRepositoryKey,
  type FactoryMergeRequest,
  type FactoryMergeResult,
  type FactoryProjectsBatchRequest,
  type FactoryProjectsBatchResult,
  type FactoryPullRequestAction,
  type FactoryQueueSnoozeRecord,
  type FactoryReadyResult,
} from "@pwragent/shared/factory-proof";
import type {
  FactoryEvidenceSnapshot,
  FactoryProjectOption,
  FactoryProjectProjection,
  FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import {
  BUILTIN_PR_EARLY_WORKFLOW_ID,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID,
  factoryOpenPrAuthority,
  withProjectOpenPrAuthority,
  type FactoryOpenPrAuthority,
  type FactoryAdvanceLocalStepRequestPayload,
  type FactoryLaunchUxActionRequestPayload,
  isStepEnabled,
  partitionWorkflowStepsByPhase,
  resolveEffectiveProjectWorkflow,
  resolveStepPromptText,
  resolveWorkflowPromptSkills,
  type FactoryAdvanceLocalStepOverrideKind,
  type FactoryLocalItem,
  type FactoryProjectSkill,
  type FactoryWorkflowLibrarySnapshot,
  type FactoryWorkflowStep,
  withCurrentFactoryBudgetHold,
} from "@pwragent/shared/factory-workflow";
import type { FactoryBudgetHoldContext } from "@pwragent/shared/factory-budget-hold";
import { setConfiguredWorktreeFolder } from "@pwragent/shared/worktree-paths";
import type { NativeVoiceApi } from "../../../../shared/native-voice";
import { copyText } from "../../lib/copy-text";
import { useDesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { BrandLockup } from "../chrome/BrandLockup";
import { WindowControls } from "../chrome/WindowControls";
import {
  DirectorVoiceButton,
  DirectorVoicePanel,
  useDirectorVoiceShortcut,
  useOperatorFocusPublisher,
} from "../native-voice/DirectorVoice";
import { factoryDirectorVoiceSettingsOpener } from "../native-voice/director-voice-settings";
import { isNativeVoiceApi } from "../native-voice/NativeVoice";
import { useUnsavedSettingsGuard } from "../settings/UnsavedSettingsChanges";
import {
  formatFactoryAgeCompact,
  resolveFactoryQueueSelection,
  type FactoryActionReceipt as FactoryActionReceiptModel,
  type FactoryDryRunPlanRow,
  type FactoryProblem,
  type FactorySetupProgress,
  type FactorySetupStepId,
} from "@pwragent/shared/factory-guided-setup";
import type { FactoryConnectTracker, FactoryReturnState } from "@pwragent/shared/factory-settings-return";
import {
  FactoryLayoutProvider,
  FactoryNarrowDetailBar,
  useFactoryActionBarInset,
  useFactoryNarrow,
  useFactoryNarrowWidth,
} from "./FactoryActionBar";
import { FactoryActionReceipt, useFactoryActionReceipts } from "./FactoryActionReceipt";
import { factoryTitlebarSpend } from "./FactoryBudgetSummary";
import { FactoryAttemptHistory } from "./FactoryAuthoritySummary";
import { FactoryFirstWork } from "./FactoryFirstWork";
import { FactoryBacklogView } from "./FactoryBacklogView";
import { FactoryDecisionDrawer } from "./FactoryDecisionDrawer";
import { useFactoryDeliveryLoops } from "./useFactoryDeliveryLoops";
import {
  countOpenDeliveryLoopIssues,
  resolveConfirmedGoLiveTarget,
  resolveFactoryProjectOwnerHost,
} from "./factory-backlog-aggregation";
import {
  buildNextChunkActionReceipt,
  buildOpenPrActionReceipt,
  INITIAL_PREPR_READ_STATE,
  parsePrNumberFromUrl,
  reduceFactoryPrePrReadState,
  resolveAcceptedActionReceipt,
  resolveFactoryPrePrHostLabels,
  shouldReceiptHoldBoardDrawer,
  shouldReceiptHoldQueueDrawer,
  type FactoryAcceptedActionReceipt,
  type FactoryAcceptedActionResolution,
  type FactoryReceiptMatchCandidate,
} from "./factory-prepr-state";
import { formatRelativeTime } from "../navigation/thread-time";
import { FactoryKanbanView } from "./FactoryKanbanView";
import { FactorySetupPill, FactorySetupStepPane, FactoryWatchingSummary } from "./FactorySetupGuide";
import {
  atlassianScopeChanges,
  atlassianScopeFromSnapshot,
  isAtlassianConfigured,
  trackersToSave,
} from "./FactoryAtlassianScope";
import { FactoryProblemDetail, useFactoryReadHealth } from "./FactoryStallRecovery";
import { canEditPeerMode, localModeControls, modeLabels, remoteModeOwner } from "./factory-mode-controls";
import { useFactoryGuidedWorkspace } from "./useFactoryGuidedWorkspace";
import { useFactoryOwnership } from "./useFactoryOwnership";
import { FactoryLocalDrawer } from "./FactoryLocalDrawer";
import { FactoryMergeAllSheet } from "./FactoryMergeAllSheet";
import { FactoryLocalAutopilotPanel, formatFactoryProjectMarkdownExport } from "./FactoryPolicyPanel";
import { FactoryPrStatusStoreContext } from "./FactoryPrChip";
import { FactoryPrStatusStore } from "./factory-pr-status-store";
import { classifyFactoryAgentEventRefresh } from "./factory-event-refresh";
import { boardPreparationItems, FactoryPreparation } from "./FactoryPreparation";
import { FactoryProjectBrief } from "./FactoryProjectBrief";
import { FactoryBranchForm, type AddProjectState } from "./FactoryProjectForm";
import { FactoryQueueRail } from "./FactoryQueueView";
import { FactoryRevertPrModal } from "./FactoryRevertPrModal";
import { FactoryModalSheet, FactoryShortcutsSheet, FactorySlideover } from "./FactorySlideover";
import { useStaleTodoKeepActiveIds } from "../thread-todos/stale-todo-keep-active";
import { FactoryTimelineView } from "./FactoryTimelineView";
import { FactoryBoardBar } from "./FactoryBoardBar";
import {
  dreamingScope, dreamingScanLabel, latestDreamingScan, newerFailure, readScheduleInventory,
  type DreamingScan, type ScopedSchedule,
} from "./factory-dreaming";
import { FactoryDreaming } from "./FactoryDreaming";
import { FactoryViewBar } from "./FactoryViewBar";
import {
  factoryRows,
  localItemToFactoryRow,
} from "./factory-board";
import {
  filterProjectDecisionTodos,
  formatBacklogBriefDraft,
} from "./factory-federation-todos";
import { collectCanonicalRepositoryKeys } from "@pwragent/shared/factory-federation";
import { partitionFactoryScopeProjects } from "./factory-scope-projects";
import { FactoryRemotePrsSheet, type FactoryRemotePrProject } from "./FactoryRemotePrs";
import { onFactoryHandoffsChanged, readFactoryHandoffs } from "./factory-handoffs";
import { factoryPrKey, factoryPrSummaries } from "./factory-pr-summary";
import {
  buildFactoryQueueItem,
  effectiveQueueRuntimeEntry,
  enterRunsFactoryPrimary,
  factoryLocalQueueItemId,
  factoryRowsWaitingOnHumanPrs,
  groupFactoryRailNeeds,
  isTombstonePhase,
  nextOpenQueueItemId,
  partitionFactoryQueue,
  projectQueueItemToBoardRow,
  resolveFactoryReceiptTargetItem,
  type FactoryQueueItem,
  type FactoryQueueRuntimeEntry,
  type FactoryReceiptTargetSpec,
} from "./factory-queue-model";
import { recordFactoryRecent } from "./factory-recents";
import { factoryTaskStarter } from "./factory-start-task";
import {
  readFactoryViewPreferences,
  readRecentFactoryProjectKeys,
  recordRecentFactoryProjectKey,
  writeFactoryViewPreferences,
  type FactoryHomeView,
  type FactoryViewMode,
} from "./factory-view-preferences";
import {
  buildFactoryFocusSnapshot,
  runFactoryUiCommand,
  type FactoryUiCommandContext,
} from "./factory-voice-focus";
import type { SubmitPreparation } from "./prepare-for-merge";
import {
  cycleFactoryScopeFilter,
  factoryScopeView,
  revealFactoryScopeProject,
  type FactoryScopeFilter,
} from "./factory-scope-filter";
import { useFactoryBackendCatalogs } from "./useFactoryBackendCatalogs";
import { useFactoryFederationTodos } from "./useFactoryFederationTodos";
import { useFactoryFleetReads, type FactoryProjectFleetEntry } from "./useFactoryFleetReads";
import { useFactoryKeyboard } from "./useFactoryKeyboard";
import { FactoryVerifyBacklog } from "./FactoryVerifyRecovery";
import { isPublicationWorkflow, launchApproval, matchesLaunchUxRequest } from "./factory-launch-policy";
import { FactoryLaunchSetup } from "./FactoryLaunchSetup";
import { FactoryMachinesPanel, type FactoryMachinesProject } from "./FactoryMachinesPanel";
import "./factory.css";
import "./factory-launch.css";
import "./factory-guided-setup.css";

type FactoryOverlay = "launch" | "policy" | "machines" | "brief" | "mergeAll" | "keys" | "prepare" | "remotePrs" | null;

/** Overlays that hold a form the operator may not have saved. */
function overlayHoldsForm(overlay: FactoryOverlay): boolean {
  return overlay === "launch" || overlay === "policy" || overlay === "machines";
}

const AUTOPILOT_IPC_CONCURRENCY = 2;

function projectRepositoryKey(project: Pick<FactoryProjectOption, "repositoryKey" | "origin">): string | undefined {
  if (project.repositoryKey) return normalizeCanonicalRepositoryKey(project.repositoryKey);
  return project.origin ? canonicalRepositoryKeyFromOrigin(project.origin) : undefined;
}

/** One entry per repository: two checkouts of it are the same project on the fleet. */
function machinesProjects(projects: readonly FactoryProjectOption[]): FactoryMachinesProject[] {
  const found = new Map<string, FactoryMachinesProject>();
  for (const project of projects) {
    const repositoryKey = projectRepositoryKey(project);
    if (repositoryKey && !found.has(repositoryKey)) {
      found.set(repositoryKey, { repositoryKey, projectKey: project.key, label: project.label });
    }
  }
  return [...found.values()];
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameFactoryProjectList(a: readonly FactoryProjectOption[], b: readonly FactoryProjectOption[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.key !== right.key
      || left.label !== right.label
      || left.path !== right.path
      || left.tracked !== right.tracked
      || left.requiresRegistration !== right.requiresRegistration
      || left.remoteOnly !== right.remoteOnly
      || left.repositoryKey !== right.repositoryKey
      || left.isGitRepository !== right.isGitRepository
      || left.origin?.owner !== right.origin?.owner
      || left.origin?.repository !== right.origin?.repository
      || left.lastActivityAt !== right.lastActivityAt
      || left.recentThreadCount !== right.recentThreadCount
      || left.activeThreadCount !== right.activeThreadCount
      || left.linkedPrCount !== right.linkedPrCount
      || left.pinned !== right.pinned
      || !sameStringArray(left.repositoryKeys, right.repositoryKeys)
      || (left.peers?.length ?? 0) !== (right.peers?.length ?? 0)
      || (left.peers ?? []).some((peer, index) => {
        const other = right.peers?.[index];
        return !other
          || peer.instanceId !== other.instanceId
          || peer.tracked !== other.tracked
          || peer.instanceLabel !== other.instanceLabel
          || peer.status !== other.status;
      })
    ) {
      return false;
    }
  }
  return true;
}

export const REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS = 150;

export function FactoryWindow() {
  const api = useDesktopApi();
  const list = api?.listFactoryProjects;
  const [projects, setProjects] = useState<FactoryProjectOption[]>();
  const registeredProjects = useMemo(() => projects?.filter((row) => row.tracked ?? !row.requiresRegistration) ?? [], [projects]);
  const [listError, setListError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [listing, setListing] = useState(true);
  const [titlebarSnapshot, setTitlebarSnapshot] = useState<FactoryAutopilotProjectSnapshot>();
  const [anyAutopilotActive, setAnyAutopilotActive] = useState(false);
  const [titlebarSetup, setTitlebarSetup] = useState<{
    progress: FactorySetupProgress;
    projectName: string;
    onOpen: () => void;
  } | undefined>(undefined);
  const [dreamingLink, setDreamingLink] = useState(0);
  const [emptyDreaming, setEmptyDreaming] = useState(false);
  const returnToProjects = useRef(false);
  const firstRunButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!emptyDreaming && returnToProjects.current) {
      firstRunButton.current?.focus();
      returnToProjects.current = false;
    }
  }, [emptyDreaming]);
  useEffect(() => api?.onFactoryDreamingLink?.(() => {
    setDreamingLink(value => value + 1);
    setEmptyDreaming(true);
  }), [api]);
  const [overlay, setOverlay] = useState<FactoryOverlay>(null);
  const [autopilotTargetProjectKey, setAutopilotTargetProjectKey] = useState<string | undefined>(undefined);
  const [factoryFocus, setFactoryFocus] = useState<OperatorFocusSnapshot>(() => ({
    view: "factory",
    factory: { mode: "board" },
  }));

  const nonNullApi = api ?? undefined;
  const directorVoiceApi = isNativeVoiceApi(nonNullApi) && nonNullApi.respondToNativeVoice
    ? nonNullApi
    : undefined;
  // Settings live in the main window; main opens Director voice's section there.
  const openDirectorVoiceSettings = useMemo(() => factoryDirectorVoiceSettingsOpener(api), [api]);
  const focusPublisherApi = nonNullApi?.publishOperatorFocus
    ? (nonNullApi as unknown as NativeVoiceApi)
    : undefined;
  useDirectorVoiceShortcut(directorVoiceApi);
  useOperatorFocusPublisher(focusPublisherApi, factoryFocus);

  const boardCommandRunnerRef = useRef<((command: FactoryUiCommand) => Promise<FactoryUiCommandResult>) | null>(null);
  const pendingUiCommandsRef = useRef<FactoryUiCommand[]>([]);
  const projectLoadStateRef = useRef({ listing: true, hasProjects: false, unavailable: false });
  projectLoadStateRef.current = {
    listing,
    hasProjects: Boolean(projects?.length),
    unavailable: !list || !api?.readFactoryProject || !api.openFactoryThread,
  };

  const reportUiCommand = api?.reportFactoryUiCommandResult;
  const drainPendingUiCommands = useCallback(() => {
    const report = reportUiCommand;
    if (!report || pendingUiCommandsRef.current.length === 0) return;
    const runner = boardCommandRunnerRef.current;
    if (runner) {
      const queued = pendingUiCommandsRef.current.splice(0);
      for (const command of queued) {
        void runner(command).then(report, () => undefined);
      }
      return;
    }
    const state = projectLoadStateRef.current;
    if (!state.listing || state.unavailable) {
      const queued = pendingUiCommandsRef.current.splice(0);
      for (const command of queued) {
        void report({
          requestId: command.requestId,
          kind: "focus_item",
          response: {
            ok: false,
            error: {
              code: state.unavailable ? "factory_not_open" : "not_found",
              message: state.unavailable
                ? "Factory is unavailable in this window."
                : "No Factory projects are registered in this profile.",
            },
          },
        });
      }
    }
  }, [reportUiCommand]);

  const registerBoardCommandRunner = useCallback(
    (runner: ((command: FactoryUiCommand) => Promise<FactoryUiCommandResult>) | null) => {
      boardCommandRunnerRef.current = runner;
      if (runner) drainPendingUiCommands();
    },
    [drainPendingUiCommands],
  );

  useEffect(() => {
    const subscribe = api?.onFactoryUiCommand;
    const report = api?.reportFactoryUiCommandResult;
    if (!subscribe || !report) return undefined;
    return subscribe((command) => {
      const runner = boardCommandRunnerRef.current;
      if (runner) {
        void runner(command).then(report, () => undefined);
        return;
      }
      const state = projectLoadStateRef.current;
      if (state.listing && !state.unavailable) {
        pendingUiCommandsRef.current.push(command);
        return;
      }
      void report({
        requestId: command.requestId,
        kind: "focus_item",
        response: {
          ok: false,
          error: {
            code: state.unavailable ? "factory_not_open" : "not_found",
            message: state.unavailable
              ? "Factory is unavailable in this window."
              : "No Factory projects are registered in this profile.",
          },
        },
      });
    });
  }, [api]);

  useEffect(() => {
    if (!listing) drainPendingUiCommands();
  }, [listing, projects?.length, listError, drainPendingUiCommands]);

  useEffect(() => {
    if (projects?.length) return;
    setFactoryFocus({ view: "factory", factory: { mode: overlay === "policy" ? "policy" : "board" } });
  }, [projects?.length, overlay]);

  useEffect(() => {
    let active = true;
    if (list) void list().then(
      (result) => {
        if (!active) return;
        setProjects((prev) => (prev && sameFactoryProjectList(prev, result) ? prev : result));
        setListing(false);
      },
      () => {
        if (!active) return;
        setListError(true);
        setListing(false);
      },
    );
    return () => { active = false; };
  }, [list, retry]);

  function refreshProjects() {
    setListing(true);
    setListError(false);
    setRetry((value) => value + 1);
  }

  useEffect(() => {
    if (!list) return undefined;
    const relist = () => setRetry((value) => value + 1);
    window.addEventListener("focus", relist);
    return () => window.removeEventListener("focus", relist);
  }, [list]);

  const [added, setAdded] = useState<{ key: string }>();
  const adding = useAddProject((key) => {
    recordFactoryRecent(key);
    setAdded({ key });
    refreshProjects();
  });

  const mode = titlebarSnapshot?.policy.autopilot.mode ?? "off";
  const unsaved = useUnsavedSettingsGuard();

  const windowRef = useRef<HTMLElement>(null);
  const narrow = useFactoryNarrowWidth(windowRef);

  const closeOverlay = useCallback(() => {
    if (overlayHoldsForm(overlay)) {
      unsaved.confirmLeave(() => setOverlay(null));
    } else {
      setOverlay(null);
    }
  }, [overlay, unsaved]);

  const openPolicyOverlay = useCallback((targetProjectKey?: string) => {
    if (overlay === "policy" && targetProjectKey === undefined) {
      unsaved.confirmLeave(() => setOverlay(null));
      return;
    }
    const open = () => {
      setAutopilotTargetProjectKey(targetProjectKey);
      setOverlay("policy");
    };
    if (overlay === "launch" || overlay === "machines") unsaved.confirmLeave(open);
    else open();
  }, [overlay, unsaved]);

  const toggleMachinesOverlay = () => {
    if (overlay === "machines") closeOverlay();
    else if (overlayHoldsForm(overlay)) unsaved.confirmLeave(() => setOverlay("machines"));
    else setOverlay("machines");
  };

  const markProjectTracked = useCallback((projectKey: string) => {
    setProjects((prev) => prev?.map((row) => (
      row.key === projectKey
        ? { ...row, tracked: true, requiresRegistration: undefined }
        : row
    )));
  }, []);

  const markProjectUntracked = useCallback((projectKey: string) => {
    setProjects((prev) => prev?.map((row) => (
      row.key === projectKey
        ? { ...row, tracked: false }
        : row
    )));
  }, []);

  return unsaved.provide(
    <main
      ref={windowRef}
      className="document-window factory-window"
      aria-label="Factory"
      data-testid="factory-window"
      data-narrow={narrow ? "true" : undefined}
    >
      <FactoryLayoutProvider narrow={narrow}>
        <header className="activity-titlebar factory-titlebar">
          <BrandLockup variant="activity-titlebar" />
          <div className="activity-titlebar__breadcrumb">
            <span className="activity-titlebar__eyebrow">Factory</span>
          </div>
          <div className="factory-titlebar-actions">
            {api?.openAutomationsWindow && (
              <button type="button" className="factory-mode-pill" onClick={() => void api.openAutomationsWindow?.({ section: "workflows" })}>
                Automations
              </button>
            )}
            {registeredProjects.length > 0 ? (
              <div className="factory-titlebar-status">
                {anyAutopilotActive && titlebarSnapshot ? (
                  <span className="factory-titlebar-spend" data-testid="factory-titlebar-spend">
                    {factoryTitlebarSpend(titlebarSnapshot)}
                  </span>
                ) : null}
                {titlebarSetup ? (
                  <FactorySetupPill
                    progress={titlebarSetup.progress}
                    projectName={titlebarSetup.projectName}
                    onOpen={titlebarSetup.onOpen}
                  />
                ) : null}
                {api?.factoryFleet ? (
                  <button
                    type="button"
                    className="factory-mode-pill"
                    aria-haspopup="dialog"
                    aria-expanded={overlay === "machines"}
                    data-testid="factory-machines-pill"
                    onClick={toggleMachinesOverlay}
                  >
                    Machines
                  </button>
                ) : null}
                <button
                  type="button"
                  className="factory-mode-pill"
                  data-mode={mode}
                  aria-haspopup="dialog"
                  aria-expanded={overlay === "policy"}
                  data-testid="factory-autopilot-pill"
                  onClick={() => openPolicyOverlay()}
                >
                  <span className="factory-mode-dot" aria-hidden="true" />
                  Autopilot · {modeLabels[mode]}
                </button>
              </div>
            ) : null}
            {directorVoiceApi ? <DirectorVoiceButton api={directorVoiceApi} /> : null}
          </div>
          <WindowControls />
        </header>

        {!list || !api?.readFactoryProject || !api.openFactoryThread ? (
          <p className="factory-initial" role="status">Factory is unavailable in this window.</p>
        ) : projects?.length ? (
          <FactoryWorkspace
            dreamingLink={dreamingLink}
            projects={registeredProjects}
            pickerProjects={projects}
            read={api.readFactoryProject}
            readBatch={api.readFactoryProjectsBatch}
            mergePr={api.mergeFactoryPullRequest}
            markReadyPr={api.markFactoryPullRequestReady}
            submit={api.submitThreadReply}
            autopilot={api.factoryAutopilot}
            deliveryLoop={api.factoryDeliveryLoop}
            openThread={api.openFactoryThread}
            listError={listError}
            adding={adding}
            added={added}
            overlay={overlay}
            autopilotTargetProjectKey={autopilotTargetProjectKey}
            setOverlay={overlay === "launch" || overlay === "machines" ? (next) => unsaved.confirmLeave(() => setOverlay(next)) : setOverlay}
            closeOverlay={closeOverlay}
            confirmLeave={unsaved.confirmLeave}
            openPolicyOverlay={openPolicyOverlay}
            onRefreshProjects={refreshProjects}
            onMarkProjectTracked={markProjectTracked}
            onMarkProjectUntracked={markProjectUntracked}
            onAutopilotSnapshot={(snapshot, anyOn) => {
              setTitlebarSnapshot(snapshot);
              setAnyAutopilotActive(anyOn);
            }}
            onTitlebarSetupChange={setTitlebarSetup}
            onFactoryFocusChange={setFactoryFocus}
            onRegisterCommandRunner={registerBoardCommandRunner}
          />
        ) : projects || listError ? (
          <>
            {emptyDreaming ? <>
              <div className="factory-dream__line factory-dream__first">
                <button type="button" className="button button--secondary factory-btn--sm" onClick={() => { returnToProjects.current = true; setEmptyDreaming(false); }}>Back to projects</button>
                <div className="factory-segmented" role="tablist" aria-label="Factory views">
                  <button type="button" role="tab" aria-selected="true" ref={focusFirstRunTab}>Dreaming</button>
                </div>
              </div>
              <FactoryDreaming api={api} projects={registeredProjects} current={registeredProjects} active />
            </> : <FirstRun listError={listError} listing={listing} adding={adding} onRetry={refreshProjects}
              dreamingRef={firstRunButton} onDreaming={() => setEmptyDreaming(true)} />}
          </>
        ) : (
          <p className="factory-initial" role="status">Loading registered projects…</p>
        )}

        {unsaved.dialog}
        {directorVoiceApi ? (
          <FactoryDirectorVoicePanel
            api={directorVoiceApi}
            desktopApi={api ?? undefined}
            factoryFocus={factoryFocus.factory}
            onOpenSettings={openDirectorVoiceSettings}
          />
        ) : null}
      </FactoryLayoutProvider>
    </main>,
  );
}

/**
 * Director voice in the Factory window. Narrow, it docks across the bottom,
 * above the open sheet's pinned action bar, so it never covers the action.
 */
function FactoryDirectorVoicePanel(props: Omit<Parameters<typeof DirectorVoicePanel>[0], "dock">) {
  const narrow = useFactoryNarrow();
  const actionBarInset = useFactoryActionBarInset();
  return <DirectorVoicePanel {...props} dock={narrow ? { bottomInset: actionBarInset ?? 0 } : undefined} />;
}

function useAddProject(onAdded: (key: string) => void): AddProjectState | undefined {
  const api = useDesktopApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pick = api?.pickDirectoryFromDisk;
  const register = api?.registerDirectoryFromDisk;
  const track = api?.factoryAutopilot;
  const addPath = useCallback((folder?: string, projectKey?: string) => {
    if (!pick || !register) return;
    setBusy(true);
    setError(undefined);
    void (async () => {
      try {
        if (projectKey && track) {
          await track({ action: "set_project_tracking", projectKey, tracked: true });
          onAdded(projectKey);
          return;
        }
        const picked = folder ? { canceled: false as const, path: folder } : await pick();
        if (picked.canceled) return;
        const result = await register({ path: picked.path });
        if (result.ok) {
          if (track) {
            try {
              await track({ action: "set_project_tracking", projectKey: result.directoryKey, tracked: true });
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Folder registered, but Factory tracking failed to save.",
              );
            }
          }
          onAdded(result.directoryKey);
        } else setError(result.message);
      } catch {
        setError("Could not add that folder.");
      } finally {
        setBusy(false);
      }
    })();
  }, [onAdded, pick, register, track]);
  return pick && register ? { add: () => addPath(), addPath, busy, error } : undefined;
}

function focusFirstRunTab(tab: HTMLButtonElement | null) {
  tab?.focus();
}

function FirstRun(props: { dreamingRef: RefObject<HTMLButtonElement | null>; onDreaming: () => void; listError: boolean; listing: boolean; adding?: AddProjectState; onRetry: () => void }) {
  return (
    <div className="factory-initial factory-first-run">
      <h1>Track a repository to start</h1>
      {props.listError ? <p role="alert">Could not load registered projects.</p> : null}
      <p>Add a local Git checkout to use with Factory.</p>
      <div className="factory-actions">
        {props.adding ? (
          <button className="button button--primary" type="button" onClick={props.adding.add} disabled={props.adding.busy}>
            {props.adding.busy ? "Adding…" : "Add a project…"}
          </button>
        ) : null}
        <button type="button" className="button button--secondary" ref={props.dreamingRef}
          onClick={props.onDreaming}>Dreaming</button>
        {props.listError ? (
          <button className="button button--secondary" type="button" onClick={props.onRetry} disabled={props.listing}>
            Try again
          </button>
        ) : null}
      </div>
      {props.adding?.error ? <p role="alert">{props.adding.error}</p> : null}
    </div>
  );
}

const INVENTORY_RETURN_REFRESH_MS = 15 * 60_000;

function FactoryWorkspace(props: {
  dreamingLink: number;
  projects: FactoryProjectOption[];
  pickerProjects: FactoryProjectOption[];
  read: (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
  readBatch?: (request: FactoryProjectsBatchRequest) => Promise<FactoryProjectsBatchResult>;
  mergePr?: (request: FactoryMergeRequest) => Promise<FactoryMergeResult>;
  markReadyPr?: (request: FactoryPullRequestAction) => Promise<FactoryReadyResult>;
  submit?: SubmitPreparation;
  autopilot?: (request: FactoryAutopilotCommand) => Promise<unknown>;
  deliveryLoop?: (request: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopSnapshot>;
  openThread: (reference: string) => Promise<void>;
  listError: boolean;
  adding?: AddProjectState;
  added?: { key: string };
  overlay: FactoryOverlay;
  autopilotTargetProjectKey?: string;
  setOverlay: (overlay: FactoryOverlay) => void;
  closeOverlay: () => void;
  confirmLeave: (leave: () => void) => void;
  openPolicyOverlay: (targetProjectKey?: string) => void;
  onRefreshProjects: () => void;
  onMarkProjectTracked: (projectKey: string) => void;
  onMarkProjectUntracked: (projectKey: string) => void;
  onAutopilotSnapshot: (snapshot: FactoryAutopilotProjectSnapshot | undefined, anyAutopilotActive: boolean) => void;
  onTitlebarSetupChange?: (setup: {
    progress: FactorySetupProgress;
    projectName: string;
    onOpen: () => void;
  } | undefined) => void;
  onFactoryFocusChange: (snapshot: OperatorFocusSnapshot) => void;
  onRegisterCommandRunner: (runner: ((command: FactoryUiCommand) => Promise<FactoryUiCommandResult>) | null) => void;
}) {
  const [dreamingCard, setDreamingCard] = useState<(Pick<ThreadTodo, "id" | "backend" | "threadId"> & { projectKey?: string })>();
  const openDreaming = (card?: ThreadTodo) => {
    setDreamingCard(card && { id: card.id, backend: card.backend, threadId: card.threadId,
      projectKey: threadTodoActionProject(card)?.key });
    handleSelectHomeView("dreaming");
  };
  const api = useDesktopApi();
  const initialPrefs = useMemo(() => readFactoryViewPreferences(), []);

  const [homeView, setHomeView] = useState<FactoryHomeView>(initialPrefs.homeView);
  const [visitedDreaming, setVisitedDreaming] = useState(homeView === "dreaming");
  const [dreamingBadge, setDreamingBadge] = useState<string>();
  const homeViewRef = useRef<FactoryHomeView>(homeView);
  homeViewRef.current = homeView;
  const [boardViewMode, setBoardViewMode] = useState<FactoryViewMode>(initialPrefs.viewMode);
  const [scopeFilter, setScopeFilter] = useState<FactoryScopeFilter | undefined>(() => {
    if (props.added?.key && props.projects.some((p) => p.key === props.added?.key)) {
      return { include: [props.added.key], exclude: [] };
    }
    if (initialPrefs.scopeFilter) return initialPrefs.scopeFilter;
    if (initialPrefs.scope !== "all") return { include: [initialPrefs.scope], exclude: [] };
    return undefined;
  });
  const [trackingProjectKey, setTrackingProjectKey] = useState<string | undefined>(undefined);
  const [hideBotsByScope, setHideBotsByScope] = useState<Record<string, boolean>>(
    () => initialPrefs.hideBotsByScope ?? {},
  );
  const [scopeOpen, setScopeOpen] = useState(false);
  const [autopilotSelectedKey, setAutopilotSelectedKey] = useState<string | undefined>(undefined);
  const [autopilotSavedLabel, setAutopilotSavedLabel] = useState<string | undefined>(undefined);
  const [closingPrId, setClosingPrId] = useState<string | undefined>(undefined);
  const [recentProjectKeys, setRecentProjectKeys] = useState<string[]>(() => {
    const stored = readRecentFactoryProjectKeys();
    const initial = props.added?.key ?? (initialPrefs.scope !== "all" ? initialPrefs.scope : undefined);
    if (initial && !stored.includes(initial)) {
      return [initial, ...stored];
    }
    return stored;
  });
  const [online, setOnline] = useState(() => navigator.onLine);
  const [handoffs, setHandoffs] = useState(readFactoryHandoffs);
  const [runtimeById, setRuntimeById] = useState<Record<string, FactoryQueueRuntimeEntry | undefined>>({});
  const [persistedSnoozesByKey, setPersistedSnoozesByKey] = useState<ReadonlyMap<string, FactoryQueueSnoozeRecord>>(() => new Map());
  const [snoozeClockNow, setSnoozeClockNow] = useState<number>(() => Date.now());
  const [revertModalTarget, setRevertModalTarget] = useState<{ item: FactoryQueueItem; mergeCommitSha?: string } | null>(null);
  const { keepActiveIds: staleTodoKeepActiveIds } = useStaleTodoKeepActiveIds();
  const [pinnedRailOrder, setPinnedRailOrder] = useState<string[] | undefined>(undefined);
  const [selectedQueueId, setSelectedQueueId] = useState<string | undefined>(undefined);
  const [selectedReceiptId, setSelectedReceiptId] = useState<string | undefined>(undefined);
  const [selectedProblemKey, setSelectedProblemKey] = useState<string | undefined>(undefined);
  const [lastViewedProblem, setLastViewedProblem] = useState<FactoryProblem | undefined>(undefined);
  const [selectedSetupStep, setSelectedSetupStep] = useState<FactorySetupStepId | undefined>(undefined);
  // At 760px or less the Queue and the selected item take turns in one
  // column. Until the operator picks a side it opens on the Queue, or on the
  // setup step Factory surfaces while the Queue is empty.
  const narrow = useFactoryNarrow();
  const [narrowPane, setNarrowPane] = useState<"list" | "detail" | undefined>(undefined);
  const receiptMetaByIdRef = useRef<Map<string, {
    projectKey: string;
    threadRef?: string;
    prNumber?: number;
    prUrl?: string;
  }>>(new Map());
  const [pendingReceiptTargets, setPendingReceiptTargets] = useState<
    Record<string, { receiptId: string; resultLabel: string; target: FactoryReceiptTargetSpec }>
  >({});
  const [boardSelectedRowKey, setBoardSelectedRowKey] = useState<string | undefined>(undefined);
  const readHealth = useFactoryReadHealth();
  const actionReceipts = useFactoryActionReceipts();
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [briefProjectKey, setBriefProjectKey] = useState<string | undefined>(undefined);
  const [briefDraft, setBriefDraft] = useState<{ text: string; nonce: number }>();

  const [autopilotSnapshots, setAutopilotSnapshots] = useState<Record<string, FactoryAutopilotProjectSnapshot | undefined>>({});
  const [federationPoliciesByRepo, setFederationPoliciesByRepo] = useState<
    Record<string, FactoryFederationRepositoryPolicySummary>
  >({});
  const [federationPolicyBusy, setFederationPolicyBusy] = useState(false);
  const federationReads = useRef(new Map<string, symbol>());
  const autopilotSnapshotsRef = useRef(autopilotSnapshots);
  const storeAutopilotSnapshot = useCallback((projectKey: string, snapshot: FactoryAutopilotProjectSnapshot) => {
    // Inventory can arrive after an IPC settles but before React renders its snapshot.
    const next = { ...autopilotSnapshotsRef.current, [projectKey]: snapshot };
    autopilotSnapshotsRef.current = next;
    setAutopilotSnapshots(next);
  }, []);
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [autopilotError, setAutopilotError] = useState<string>();
  const ownership = useFactoryOwnership(props.autopilot);
  const [autopilotRefreshNonce, setAutopilotRefreshNonce] = useState(0);
  const [workflowLibraryRefreshNonce, setWorkflowLibraryRefreshNonce] = useState(0);
  const [prePrReadState, setPrePrReadState] = useState(INITIAL_PREPR_READ_STATE);
  const prePrRequestSeqRef = useRef(0);
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0);
  const [acceptedActionReceipt, setAcceptedActionReceipt] = useState<FactoryAcceptedActionReceipt | undefined>(undefined);
  const [workflowLibrary, setWorkflowLibrary] = useState<FactoryWorkflowLibrarySnapshot | undefined>(undefined);
  /** The budget that the title bar shows. A budget hold is compared with it, never with the amounts it was refused at. */
  const budgetHoldContext = useCallback((projectKey: string): FactoryBudgetHoldContext => {
    const snapshot = autopilotSnapshots[projectKey];
    return { budget: snapshot?.budget, budgetReadAt: snapshot?.observedAt, assignment: workflowLibrary?.assignments?.[projectKey] };
  }, [autopilotSnapshots, workflowLibrary]);
  const localItems = useMemo(() => {
    const now = Date.now();
    const current = prePrReadState.items.map((item) => withCurrentFactoryBudgetHold(item, budgetHoldContext(item.projectKey), now));
    return current.some((item, index) => item !== prePrReadState.items[index]) ? current : prePrReadState.items;
  }, [budgetHoldContext, prePrReadState.items]);
  // Read the work and its budget again when the next hold ends, so an open window shows no hold from the day before.
  const nextHoldEnd = useMemo(() => {
    const now = Date.now();
    return Math.min(...prePrReadState.items.map(({ run }) => run?.heldUntil && run.heldUntil > now ? run.heldUntil : Infinity));
  }, [prePrReadState.items]);
  useEffect(() => {
    if (!Number.isFinite(nextHoldEnd)) return undefined;
    const timer = window.setTimeout(() => {
      setLocalRefreshNonce((n) => n + 1);
      setAutopilotRefreshNonce((n) => n + 1);
    }, Math.min(Math.max(50, nextHoldEnd - Date.now() + 50), 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [nextHoldEnd]);
  const [skillsByProject, setSkillsByProject] = useState<Record<string, FactoryProjectSkill[] | undefined>>({});
  const [localStepBusy, setLocalStepBusy] = useState(false);
  const [localStepError, setLocalStepError] = useState<string | undefined>(undefined);

  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const drawerRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const queueRef = useRef<HTMLElement>(null);
  const armedTimerRef = useRef<number | undefined>(undefined);
  const advanceTimerRef = useRef<number | undefined>(undefined);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const lostFocusAtRef = useRef<number | undefined>(undefined);
  const initialReadStartedRef = useRef(false);
  const syncedInventoryRef = useRef<Record<string, string>>({});
  const fetchedSnapshotNonceRef = useRef<Map<string, number>>(new Map());
  const syncClaimedNonceRef = useRef<Map<string, number>>(new Map());
  const inFlightSnapshotRef = useRef<Map<string, {
    nonce: number;
    promise: Promise<FactoryAutopilotProjectSnapshot | undefined>;
  }>>(new Map());
  const autopilotSessionRef = useRef(0);
  const projectQueueCacheRef = useRef<Map<string, {
    project: FactoryProjectOption;
    entry: FactoryProjectFleetEntry | undefined;
    ap: FactoryAutopilotProjectSnapshot | undefined;
    locals: readonly FactoryLocalItem[] | undefined;
    hasAutopilot: boolean;
    items: FactoryQueueItem[];
    rowCount: number;
    reviewCount: number;
    latestUpdatedAt: number;
  }>>(new Map());
  const requestedPrDetailsRef = useRef<Set<string>>(new Set());
  const prStatusStoreRef = useRef<FactoryPrStatusStore | null>(null);
  if (!prStatusStoreRef.current) {
    prStatusStoreRef.current = new FactoryPrStatusStore();
  }
  const prStatusStore = prStatusStoreRef.current;

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2200);
  }, []);

  useEffect(() => () => {
    if (armedTimerRef.current !== undefined) window.clearTimeout(armedTimerRef.current);
    if (advanceTimerRef.current !== undefined) window.clearTimeout(advanceTimerRef.current);
    if (toastTimerRef.current !== undefined) window.clearTimeout(toastTimerRef.current);
  }, []);

  const projectByKey = useMemo(
    () => new Map(props.projects.map((p) => [p.key, p])),
    [props.projects],
  );

  // Keys of projects that are no longer tracked are ignored, so a removed
  // project falls back to the rest of the filter, or to All tracked.
  const projectKeys = useMemo(() => props.projects.map((p) => p.key), [props.projects]);
  const scopeView = useMemo(() => factoryScopeView(scopeFilter, projectKeys), [projectKeys, scopeFilter]);
  const activeSelectedKeys = scopeView.visibleKeys;
  const activeScope = scopeView.scope;
  const singleProject = activeScope === "all"
    ? undefined
    : projectByKey.get(activeScope);
  const primaryProject = singleProject ?? props.projects.find((p) => p.origin) ?? props.projects[0];
  const scopedProjects = useMemo(() => {
    if (activeSelectedKeys) {
      return props.projects.filter((p) => activeSelectedKeys.has(p.key));
    }
    return singleProject ? [singleProject] : props.projects;
  }, [activeSelectedKeys, props.projects, singleProject]);

  // Status bursts can contain one notification per PR. Index the tracked
  // repositories once per scope change instead of scanning projects per PR.
  const statusProjects = useMemo(() => {
    const byRepo = new Map<string, FactoryProjectOption[]>();
    for (const project of props.projects) {
      const key = projectRepositoryKey(project);
      if (!key) continue;
      const visible = byRepo.get(key) ?? [];
      if (!activeSelectedKeys || activeSelectedKeys.has(project.key)) visible.push(project);
      byRepo.set(key, visible);
    }
    return byRepo;
  }, [activeSelectedKeys, props.projects]);
  const statusProjectsRef = useRef(statusProjects);
  statusProjectsRef.current = statusProjects;

  const fleet = useFactoryFleetReads({
    readProject: props.read,
    readProjectsBatch: props.readBatch,
  });

  // Initial read of scoped projects on mount or when projects list populates.
  useEffect(() => {
    if (initialReadStartedRef.current || !online || scopedProjects.length === 0) return;
    initialReadStartedRef.current = true;
    void fleet.readProjects(scopedProjects);
  }, [fleet, online, scopedProjects]);

  // Hydrate persisted Queue snoozes from profile SQLite once on mount (0 SQLite writes).
  useEffect(() => {
    const listSnoozes = api?.listFactoryQueueSnoozes;
    if (!listSnoozes) return;
    let active = true;
    void listSnoozes().then((records) => {
      if (!active || !Array.isArray(records)) return;
      const map = new Map<string, FactoryQueueSnoozeRecord>();
      for (const record of records) {
        map.set(factoryQueueSnoozeKey(record.repositoryKey, record.prNumber), record);
      }
      setPersistedSnoozesByKey(map);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [api?.listFactoryQueueSnoozes]);

  // Handle newly added project.
  const handledAddedRef = useRef(props.added);
  useEffect(() => {
    if (!props.added || handledAddedRef.current === props.added) return;
    const match = props.projects.find((p) => p.key === props.added?.key);
    if (!match) return;
    handledAddedRef.current = props.added;
    setScopeFilter({ include: [match.key], exclude: [] });
    writeFactoryViewPreferences({ scope: match.key, scopeFilter: { include: [match.key], exclude: [] } });
    if (online) void fleet.readProjects([match]);
  }, [fleet, online, props.added, props.projects]);

  // Online/offline listeners.
  useEffect(() => {
    const onChange = () => setOnline(navigator.onLine);
    window.addEventListener("online", onChange);
    window.addEventListener("offline", onChange);
    return () => {
      window.removeEventListener("online", onChange);
      window.removeEventListener("offline", onChange);
    };
  }, []);

  // Window focus return refresh (>15m away).
  useEffect(() => {
    const onBlur = () => { lostFocusAtRef.current = Date.now(); };
    const onFocus = () => {
      const awaySince = lostFocusAtRef.current;
      lostFocusAtRef.current = undefined;
      if (online && awaySince !== undefined && Date.now() - awaySince >= INVENTORY_RETURN_REFRESH_MS) {
        void fleet.readProjects(scopedProjects, { refresh: true });
      }
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [fleet, online, scopedProjects]);

  // Review-coverage push notifications queue and flush without dropping events or firing redundant reads.
  const coverageGenRef = useRef(0);
  const lastCoverageCoveredGenRef = useRef(0);
  const dirtyCoverageKeysRef = useRef<Set<string>>(new Set());
  const coverageTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const onlineRef = useRef(online);
  onlineRef.current = online;

  const { readProjects: readFleetProjects, isBusy: isFleetBusy } = fleet;
  const projectByKeyRef = useRef(projectByKey);
  projectByKeyRef.current = projectByKey;
  const scopedProjectsRef = useRef(scopedProjects);
  scopedProjectsRef.current = scopedProjects;

  const flushDirtyCoverage = useCallback(() => {
    if (!onlineRef.current || isFleetBusy()) return;
    if (dirtyCoverageKeysRef.current.size === 0) return;
    if (lastCoverageCoveredGenRef.current >= coverageGenRef.current) {
      dirtyCoverageKeysRef.current.clear();
      return;
    }
    const gen = coverageGenRef.current;
    const keys = [...dirtyCoverageKeysRef.current];
    dirtyCoverageKeysRef.current.clear();
    const toRead = keys
      .map((key) => projectByKeyRef.current.get(key))
      .filter((p): p is FactoryProjectOption => Boolean(p && p.origin));
    if (toRead.length === 0) return;
    void readFleetProjects(toRead, { waitForReviewCoverage: false }).then((ok) => {
      if (ok) {
        lastCoverageCoveredGenRef.current = Math.max(lastCoverageCoveredGenRef.current, gen);
      }
    });
  }, [isFleetBusy, readFleetProjects]);

  const localRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingAutopilotRefreshRef = useRef(false);
  const knownFactoryThreadsRef = useRef<{ prThreadIds: Set<string>; localThreadIds: Set<string> }>({
    prThreadIds: new Set(),
    localThreadIds: new Set(),
  });

  useEffect(() => {
    const prThreadIds = new Set<string>();
    for (const entry of fleet.entriesByProject.values()) {
      for (const pr of entry.inventory?.pullRequests ?? []) {
        for (const thread of pr.localState?.threads ?? []) {
          const parsed = parseThreadUrl(thread.threadRef);
          if (parsed?.threadId) prThreadIds.add(parsed.threadId);
        }
      }
    }
    for (const snapshot of Object.values(autopilotSnapshots)) {
      for (const linked of Object.values(snapshot?.linkedThreadsByPrUrl ?? {})) {
        if (linked?.threadId) prThreadIds.add(linked.threadId);
      }
    }
    const localThreadIds = new Set<string>();
    for (const item of localItems) {
      if (item.threadId) localThreadIds.add(item.threadId);
    }
    knownFactoryThreadsRef.current = { prThreadIds, localThreadIds };
  }, [autopilotSnapshots, fleet.entriesByProject, localItems]);

  useEffect(() => {
    const onAgentEvent = api?.onAgentEvent;
    if (!onAgentEvent) return undefined;
    const scheduleLocalRefresh = () => {
      if (localRefreshTimerRef.current !== undefined) clearTimeout(localRefreshTimerRef.current);
      localRefreshTimerRef.current = setTimeout(() => {
        localRefreshTimerRef.current = undefined;
        setLocalRefreshNonce((n) => n + 1);
      }, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS);
    };
    const scheduleThreadProjectionRefresh = (projects = scopedProjectsRef.current, refreshAutopilot = true) => {
      if (projects.length === 0) return;
      coverageGenRef.current += 1;
      for (const project of projects) {
        dirtyCoverageKeysRef.current.add(project.key);
      }
      if (refreshAutopilot) pendingAutopilotRefreshRef.current = true;
      if (coverageTimerRef.current !== undefined) clearTimeout(coverageTimerRef.current);
      coverageTimerRef.current = setTimeout(() => {
        coverageTimerRef.current = undefined;
        flushDirtyCoverage();
        if (pendingAutopilotRefreshRef.current) {
          pendingAutopilotRefreshRef.current = false;
          setAutopilotRefreshNonce((n) => n + 1);
        }
      }, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS);
    };
    const unsubscribe = onAgentEvent((event: AgentEvent) => {
      const method = event.notification.method;
      const isRemote = event.federationTarget?.scope === "remote";
      const refreshDecision = classifyFactoryAgentEventRefresh(event, knownFactoryThreadsRef.current);
      if (refreshDecision.refreshPrProjection) {
        scheduleThreadProjectionRefresh();
      }
      if (refreshDecision.refreshLocalItems) {
        if (method === "thread/pullRequests/updated") prePrRequestSeqRef.current += 1;
        scheduleLocalRefresh();
      }
      if (method === "pullRequest/status/updated") {
        const pr = (event.notification.params as { pr?: PrSummary } | undefined)?.pr;
        if (!pr) return;
        if (!isRemote) prStatusStore.observeLiveStatuses([pr], Date.now());
        const identity = resolvePullRequestIdentity(pr);
        const keys = new Set([identity, identity.sourceRepository].flatMap((ref) => {
          const key = ref && normalizeCanonicalRepositoryKey(`${ref.provider}/${ref.org}/${ref.repo}`);
          return key ? [key] : [];
        }));
        const affected = [...keys].filter((key) => statusProjectsRef.current.has(key));
        if (!affected.length) return;
        // The attachment list need not change on close, reopen or merge.
        // Discard an earlier local read even during the debounce interval.
        prePrRequestSeqRef.current += 1;
        scheduleLocalRefresh();
        scheduleThreadProjectionRefresh(affected.flatMap((key) => statusProjectsRef.current.get(key) ?? []), false);
        return;
      }
      if (refreshDecision.stopAfterRefresh || isRemote) return;
      if (method !== "factory/reviewCoverage/updated") return;
      const notification = event.notification as FactoryReviewCoverageUpdatedNotification;
      const targetKey = notification.params.projectKey;
      if (!scopedProjectsRef.current.some((p) => p.key === targetKey)) return;
      coverageGenRef.current += 1;
      dirtyCoverageKeysRef.current.add(targetKey);
      if (coverageTimerRef.current !== undefined) clearTimeout(coverageTimerRef.current);
      coverageTimerRef.current = setTimeout(() => {
        coverageTimerRef.current = undefined;
        flushDirtyCoverage();
        if (pendingAutopilotRefreshRef.current) {
          pendingAutopilotRefreshRef.current = false;
          setAutopilotRefreshNonce((n) => n + 1);
        }
      }, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS);
    });
    return () => {
      if (coverageTimerRef.current !== undefined) {
        clearTimeout(coverageTimerRef.current);
        coverageTimerRef.current = undefined;
      }
      pendingAutopilotRefreshRef.current = false;
      if (localRefreshTimerRef.current !== undefined) {
        clearTimeout(localRefreshTimerRef.current);
        localRefreshTimerRef.current = undefined;
      }
      unsubscribe();
    };
  }, [api?.onAgentEvent, flushDirtyCoverage, prStatusStore]);

  // Read global Factory workflow library (PR Early / PR Late / custom workflows & prompt snippets).
  useEffect(() => {
    const readLibrary = api?.readFactoryWorkflowLibrary;
    if (!readLibrary) return undefined;
    let active = true;
    void readLibrary().then(
      (snapshot) => {
        if (!active) return;
        setWorkflowLibrary(snapshot);
        readHealth.recordSuccess({
          id: "workflow-library",
          label: "Workflow library",
          scopeLabel: "This Mac",
        });
      },
      (cause) => {
        if (!active) return;
        readHealth.recordFailure({
          id: "workflow-library",
          label: "Workflow library",
          scopeLabel: "This Mac",
          error: cause instanceof Error ? cause.message : "Could not read workflow library.",
        });
      },
    );
    return () => {
      active = false;
    };
  }, [api?.readFactoryWorkflowLibrary, readHealth.recordFailure, readHealth.recordSuccess, workflowLibraryRefreshNonce]);

  // Read local & federated pre-PR threads across tracked projects (owner-computed git state + workflow runs).
  // Uses stale-while-revalidate + monotonic request sequencing so a failed refresh never silently wipes rows,
  // keys the effect on tracked project keys so metadata-only relists never double-fire IPCs on focus,
  // and reports read health (§5.2, §5.3).
  const trackedProjectKeysSignature = props.projects.map((p) => p.key).join("\0");
  // An operator can view a failure on a peer that tracks this repository without enrolling this Mac.
  const recoveryRepositorySignature = useMemo(() => {
    if (homeView !== "backlog" || activeScope !== "all" || activeSelectedKeys) return "";
    const tracked = new Set(props.projects.map(projectRepositoryKey));
    const repositories = new Set<string>();
    for (const project of props.pickerProjects) {
      const key = projectRepositoryKey(project);
      if (key && !tracked.has(key) && project.peers?.some(peer => peer.tracked)) repositories.add(key);
    }
    return [...repositories].sort().join("\0");
  }, [homeView, activeScope, activeSelectedKeys, props.projects, props.pickerProjects]);
  const stableTrackedProjectKeys = useMemo(
    () => (trackedProjectKeysSignature ? trackedProjectKeysSignature.split("\0") : []),
    [trackedProjectKeysSignature],
  );
  useEffect(() => {
    const readLocals = api?.readFactoryLocalItems;
    const recoveryRepositories = recoveryRepositorySignature ? recoveryRepositorySignature.split("\0") : [];
    if (!readLocals || (!stableTrackedProjectKeys.length && !recoveryRepositories.length)) {
      prePrRequestSeqRef.current += 1;
      setPrePrReadState((prev) => reduceFactoryPrePrReadState(prev, { type: "reset" }));
      return undefined;
    }
    const activeProjectKeySet = new Set([...stableTrackedProjectKeys, ...recoveryRepositories.map(repo => "repo:" + repo)]);
    setPrePrReadState((prev) => reduceFactoryPrePrReadState(prev, {
      type: "prune",
      activeProjectKeys: activeProjectKeySet,
    }));
    let active = true;
    const scopeLabel = "This Mac";
    const load = () => {
      const seq = ++prePrRequestSeqRef.current;
      const startedAt = Date.now();
      setPrePrReadState((prev) => reduceFactoryPrePrReadState(prev, { type: "start", seq }));
      void readLocals({
        projectKeys: stableTrackedProjectKeys,
        ...(recoveryRepositories.length ? { recoveryRepositories } : {}),
      }).then(
        (items) => {
          if (!active || seq !== prePrRequestSeqRef.current) return;
          const observedAt = Math.max(startedAt, Date.now());
          setPrePrReadState((prev) => reduceFactoryPrePrReadState(prev, {
            type: "succeed",
            seq,
            items,
            now: observedAt,
            projectKeys: activeProjectKeySet,
          }));
          readHealth.recordSuccess({
            id: "local-items",
            label: "Pre-PR work",
            scopeLabel,
            observedAt,
          });
        },
        (cause) => {
          if (!active || seq !== prePrRequestSeqRef.current) return;
          const attemptedAt = Math.max(startedAt, Date.now());
          const message = cause instanceof Error && cause.message.trim()
            ? cause.message.trim()
            : "Timed out reading pre-PR work.";
          // Never clear `localItems` on failure: preserve last good rows as stale (§5.2).
          setPrePrReadState((prev) => reduceFactoryPrePrReadState(prev, {
            type: "fail",
            seq,
            error: message,
            now: attemptedAt,
          }));
          readHealth.recordFailure({
            id: "local-items",
            label: "Pre-PR work",
            scopeLabel,
            error: message,
            attemptedAt,
          });
        },
      );
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [api?.readFactoryLocalItems, localRefreshNonce, readHealth.recordFailure, readHealth.recordSuccess, stableTrackedProjectKeys, recoveryRepositorySignature]);

  const retryPrePrRead = useCallback(() => {
    setLocalRefreshNonce((n) => n + 1);
  }, []);

  // A Verify claim may settle with no turn event or reminder. Re-read only while a step is in flight.
  useEffect(() => {
    if (prePrReadState.loading || !localItems.some(item => item.run?.running?.stepId === "verify")) return;
    const timer = window.setTimeout(retryPrePrRead, 10_000);
    return () => window.clearTimeout(timer);
  }, [prePrReadState.loading, localItems, retryPrePrRead]);

  const localItemsByProject = useMemo(() => {
    const map = new Map<string, FactoryLocalItem[]>();
    for (const item of localItems) {
      const bucket = map.get(item.projectKey) ?? [];
      bucket.push(item);
      map.set(item.projectKey, bucket);
    }
    return map;
  }, [localItems]);

  useEffect(() => {
    if (!online || fleet.pending) return;
    if (dirtyCoverageKeysRef.current.size === 0) return;
    if (coverageTimerRef.current !== undefined) return;
    flushDirtyCoverage();
  }, [fleet.pending, flushDirtyCoverage, online]);

  useEffect(() => onFactoryHandoffsChanged(() => setHandoffs(readFactoryHandoffs())), []);

  // Sync worktree base directory for federated to-do matching.
  const [worktreeFolderRevision, setWorktreeFolderRevision] = useState(0);
  useEffect(() => {
    const readSettings = api?.readSettings;
    if (!readSettings) return undefined;
    let active = true;
    const sync = () => {
      void readSettings({}).then((response) => {
        if (!active) return;
        setConfiguredWorktreeFolder(response.snapshot?.worktrees?.baseDirectory);
        setWorktreeFolderRevision((v) => v + 1);
      }, () => undefined);
    };
    sync();
    const dispose = api?.onSettingsRuntimeChanged?.(sync);
    return () => {
      active = false;
      dispose?.();
    };
  }, [api?.onSettingsRuntimeChanged, api?.readSettings]);

  // Load Autopilot policy snapshots for every tracked project (so multi-project modes & riskRouting are truthful on cold open).
  const primaryProjectKey = primaryProject?.key;
  const primaryProjectOriginRepo = primaryProject?.origin
    ? `${primaryProject.origin.owner}/${primaryProject.origin.repository}`
    : undefined;

  useEffect(() => {
    fetchedSnapshotNonceRef.current.clear();
    syncClaimedNonceRef.current.clear();
    inFlightSnapshotRef.current.clear();
    syncedInventoryRef.current = {};
  }, [props.autopilot]);

  useEffect(() => {
    const session = ++autopilotSessionRef.current;
    return () => {
      if (autopilotSessionRef.current === session) {
        autopilotSessionRef.current += 1;
      }
    };
  }, [props.autopilot, autopilotRefreshNonce]);

  useEffect(() => {
    const autopilot = props.autopilot;
    if (!autopilot || props.projects.length === 0) return undefined;
    const pendingProjects = props.projects.filter(
      (project) =>
        fetchedSnapshotNonceRef.current.get(project.key) !== autopilotRefreshNonce
        && syncClaimedNonceRef.current.get(project.key) !== autopilotRefreshNonce,
    );
    if (pendingProjects.length === 0) return undefined;
    for (const project of pendingProjects) {
      fetchedSnapshotNonceRef.current.set(project.key, autopilotRefreshNonce);
    }
    const session = autopilotSessionRef.current;
    let active = true;
    let cursor = 0;
    const dispatchedKeys = new Set<string>();
    const concurrency = Math.min(AUTOPILOT_IPC_CONCURRENCY, pendingProjects.length);
    const worker = async () => {
      while (active && cursor < pendingProjects.length) {
        const project = pendingProjects[cursor++]!;
        if (syncClaimedNonceRef.current.get(project.key) === autopilotRefreshNonce) {
          dispatchedKeys.add(project.key);
          continue;
        }
        dispatchedKeys.add(project.key);
        const repo = project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined;
        const snapshotPromise = autopilot({
          action: "snapshot",
          projectKey: project.key,
          repository: repo,
        }).then(
          (result) => {
            if (autopilotSessionRef.current === session) {
              readHealth.recordSuccess({
                id: `policy:${project.key}`,
                label: "Policy",
                scopeLabel: project.label,
              });
            }
            return result as FactoryAutopilotProjectSnapshot;
          },
          (cause) => {
            if (autopilotSessionRef.current === session) {
              readHealth.recordFailure({
                id: `policy:${project.key}`,
                label: "Policy",
                scopeLabel: project.label,
                error: cause instanceof Error ? cause.message : "Could not read Autopilot policy.",
              });
            }
            return undefined;
          },
        );
        const inFlightEntry = { nonce: autopilotRefreshNonce, promise: snapshotPromise };
        inFlightSnapshotRef.current.set(project.key, inFlightEntry);
        try {
          const snapshot = await snapshotPromise;
          if (inFlightSnapshotRef.current.get(project.key) === inFlightEntry) {
            inFlightSnapshotRef.current.delete(project.key);
          }
          if (autopilotSessionRef.current !== session) return;
          if (!snapshot) {
            if (fetchedSnapshotNonceRef.current.get(project.key) === autopilotRefreshNonce) {
              fetchedSnapshotNonceRef.current.delete(project.key);
            }
            continue;
          }
          storeAutopilotSnapshot(project.key, snapshot);
          setAutopilotError(undefined);
        } catch {
          if (inFlightSnapshotRef.current.get(project.key) === inFlightEntry) {
            inFlightSnapshotRef.current.delete(project.key);
          }
          if (fetchedSnapshotNonceRef.current.get(project.key) === autopilotRefreshNonce) {
            fetchedSnapshotNonceRef.current.delete(project.key);
          }
        }
      }
    };
    void Promise.all(Array.from({ length: concurrency }, worker));
    return () => {
      active = false;
      for (const project of pendingProjects) {
        if (
          !dispatchedKeys.has(project.key)
          && syncClaimedNonceRef.current.get(project.key) !== autopilotRefreshNonce
          && fetchedSnapshotNonceRef.current.get(project.key) === autopilotRefreshNonce
        ) {
          fetchedSnapshotNonceRef.current.delete(project.key);
        }
      }
    };
  }, [props.autopilot, props.projects, autopilotRefreshNonce, storeAutopilotSnapshot]);

  // Sync observed inventory into Autopilot runs (zero extra GitHub queries).
  useEffect(() => {
    const autopilot = props.autopilot;
    if (!autopilot) return undefined;
    const pendingSyncs: Array<{
      project: FactoryProjectOption;
      inventory: NonNullable<FactoryProjectFleetEntry["inventory"]>;
      syncKey: string;
      claimed: boolean;
      inFlightSnapshot?: Promise<FactoryAutopilotProjectSnapshot | undefined>;
    }> = [];
    for (const project of scopedProjects) {
      const entry = fleet.entriesByProject.get(project.key);
      const inventory = entry?.inventory;
      if (!inventory?.repository.id || inventory.projectKey !== project.key) continue;
      const syncKey = `${inventory.projectKey}:${inventory.repository.id}:${inventory.authority.observedAt}:${inventory.pullRequests.length}:${autopilotRefreshNonce}`;
      if (syncedInventoryRef.current[project.key] === syncKey) continue;
      syncedInventoryRef.current[project.key] = syncKey;
      const existingSnapshot = autopilotSnapshotsRef.current[project.key];
      const expectedRepo = `${inventory.repository.owner}/${inventory.repository.name}`.toLowerCase();
      if (
        inventory.pullRequests.length === 0
        && existingSnapshot
        && existingSnapshot.runs.length === 0
        && existingSnapshot.repository?.toLowerCase() === expectedRepo
      ) {
        continue;
      }
      const inFlight = inFlightSnapshotRef.current.get(project.key);
      const matchingInFlight = inFlight && inFlight.nonce === autopilotRefreshNonce ? inFlight.promise : undefined;
      if (inventory.pullRequests.length === 0 && !existingSnapshot && matchingInFlight) {
        pendingSyncs.push({ project, inventory, syncKey, claimed: false, inFlightSnapshot: matchingInFlight });
      } else {
        syncClaimedNonceRef.current.set(project.key, autopilotRefreshNonce);
        pendingSyncs.push({ project, inventory, syncKey, claimed: true });
      }
    }
    if (pendingSyncs.length === 0) return undefined;
    const session = autopilotSessionRef.current;
    let active = true;
    let cursor = 0;
    const dispatchedKeys = new Set<string>();
    const concurrency = Math.min(AUTOPILOT_IPC_CONCURRENCY, pendingSyncs.length);
    const worker = async () => {
      while (active && cursor < pendingSyncs.length) {
        const { project, inventory, syncKey, claimed, inFlightSnapshot } = pendingSyncs[cursor++]!;
        try {
          if (inFlightSnapshot) {
            const snapshot = await inFlightSnapshot;
            if (!active || autopilotSessionRef.current !== session || syncedInventoryRef.current[project.key] !== syncKey) {
              return;
            }
            const expectedRepo = `${inventory.repository.owner}/${inventory.repository.name}`.toLowerCase();
            if (
              snapshot
              && snapshot.runs.length === 0
              && snapshot.repository?.toLowerCase() === expectedRepo
            ) {
              dispatchedKeys.add(project.key);
              continue;
            }
          }
          dispatchedKeys.add(project.key);
          const outOfScopePrNumbers = inventory.remotePullRequests?.map((pr) => pr.number);
          const result = await autopilot({
            action: "sync_inventory",
            projectKey: project.key,
            repository: `${inventory.repository.owner}/${inventory.repository.name}`,
            repositoryId: inventory.repository.id!,
            pullRequests: factoryInventorySyncInputs(inventory.pullRequests),
            ...(inventory.viewerLogin ? { viewerLogin: inventory.viewerLogin } : {}),
            ...(outOfScopePrNumbers && outOfScopePrNumbers.length > 0 ? { outOfScopePrNumbers } : {}),
          });
          if (autopilotSessionRef.current !== session || syncedInventoryRef.current[project.key] !== syncKey) {
            return;
          }
          fetchedSnapshotNonceRef.current.set(project.key, autopilotRefreshNonce);
          storeAutopilotSnapshot(project.key, result as FactoryAutopilotProjectSnapshot);
        } catch {
          if (syncedInventoryRef.current[project.key] === syncKey) {
            delete syncedInventoryRef.current[project.key];
          }
          if (claimed && syncClaimedNonceRef.current.get(project.key) === autopilotRefreshNonce) {
            syncClaimedNonceRef.current.delete(project.key);
            if (!autopilotSnapshotsRef.current[project.key] && fetchedSnapshotNonceRef.current.get(project.key) === autopilotRefreshNonce) {
              fetchedSnapshotNonceRef.current.delete(project.key);
            }
          }
        }
      }
    };
    void Promise.all(Array.from({ length: concurrency }, worker));
    return () => {
      active = false;
      for (const { project, syncKey, claimed } of pendingSyncs) {
        if (!dispatchedKeys.has(project.key)) {
          if (syncedInventoryRef.current[project.key] === syncKey) {
            delete syncedInventoryRef.current[project.key];
          }
          if (claimed && syncClaimedNonceRef.current.get(project.key) === autopilotRefreshNonce) {
            syncClaimedNonceRef.current.delete(project.key);
            if (!autopilotSnapshotsRef.current[project.key] && fetchedSnapshotNonceRef.current.get(project.key) === autopilotRefreshNonce) {
              fetchedSnapshotNonceRef.current.delete(project.key);
            }
          }
        }
      }
    };
  }, [props.autopilot, fleet.entriesByProject, scopedProjects, autopilotRefreshNonce, storeAutopilotSnapshot]);

  const scopedProjectKeys = useMemo(
    () => scopedProjects.map((project) => project.key),
    [scopedProjects],
  );
  const scopedProjectKeySet = useMemo(
    () => new Set(scopedProjectKeys),
    [scopedProjectKeys],
  );
  const deliveryLoopProjectKeys = useMemo(() => {
    if (
      props.overlay === "policy"
      && autopilotSelectedKey
      && !scopedProjectKeys.includes(autopilotSelectedKey)
      && projectByKey.has(autopilotSelectedKey)
    ) {
      return [...scopedProjectKeys, autopilotSelectedKey];
    }
    return scopedProjectKeys;
  }, [autopilotSelectedKey, projectByKey, props.overlay, scopedProjectKeys]);
  const linearTeamByProject = useMemo(() => {
    const record: Record<string, string | undefined> = {};
    for (const project of props.projects) {
      const team = autopilotSnapshots[project.key]?.policy.intake.linearTeam;
      if (team) record[project.key] = team;
    }
    return record;
  }, [autopilotSnapshots, props.projects]);

  const [activeBacklogProjectKey, setActiveBacklogProjectKey] = useState<string>();
  // Bumped by the Fleet popover's "Review in Backlog" to open the External filter;
  // pending until the Backlog view, which may mount with the switch, applies it.
  const [backlogExternalRequest, setBacklogExternalRequest] = useState(0);
  const [backlogExternalHandled, setBacklogExternalHandled] = useState(0);
  const deliveryLoopState = useFactoryDeliveryLoops({
    command: props.deliveryLoop,
    projectKeys: deliveryLoopProjectKeys,
    linearTeamByProject,
    refreshNonce: autopilotRefreshNonce,
    refreshOnSync: homeView === "backlog",
    watchProjectKey: homeView === "backlog" ? activeBacklogProjectKey ?? primaryProjectKey : primaryProjectKey,
    onReadSuccess: (projectKey, observedAt) => {
      const label = projectByKey.get(projectKey)?.label ?? "Delivery loop";
      readHealth.recordSuccess({
        id: "delivery-loop",
        label: "Delivery loop",
        scopeLabel: label,
        observedAt,
      });
    },
    onReadFailure: (projectKey, err) => {
      const label = projectByKey.get(projectKey)?.label ?? "Delivery loop";
      readHealth.recordFailure({
        id: "delivery-loop",
        label: "Delivery loop",
        scopeLabel: label,
        error: err,
      });
    },
  });
  const scopedDeliveryLoopSnapshots = useMemo(
    () => deliveryLoopState.snapshots.filter((snapshot) => scopedProjectKeySet.has(snapshot.projectKey)),
    [deliveryLoopState.snapshots, scopedProjectKeySet],
  );
  const primaryDeliveryLoopSnapshot = primaryProjectKey
    && deliveryLoopState.snapshotsByProject[primaryProjectKey]?.projectKey === primaryProjectKey
    ? deliveryLoopState.snapshotsByProject[primaryProjectKey]
    : undefined;

  // Sync only changed fleet inventory read entries into ReadHealth in O(changed) (§5.3).
  const prevFleetEntriesRef = useRef<Map<string, unknown>>(new Map());
  useEffect(() => {
    const prevEntries = prevFleetEntriesRef.current;
    const changedEntries: Array<{ projectKey: string; label: string; error?: string; observedAt?: number }> = [];
    for (const [projectKey, entry] of fleet.entriesByProject) {
      if (prevEntries.get(projectKey) === entry) continue;
      if (entry.error || entry.inventory) {
        changedEntries.push({
          projectKey,
          label: entry.label,
          ...(entry.error ? { error: entry.error } : {}),
          ...(entry.inventory ? { observedAt: entry.inventory.authority.observedAt } : {}),
        });
      }
    }
    prevFleetEntriesRef.current = new Map(fleet.entriesByProject);
    if (changedEntries.length > 0) {
      readHealth.syncInventoryEntries(changedEntries);
    }
  }, [fleet.entriesByProject, readHealth.syncInventoryEntries]);

  // Build rows & queue items across all loaded projects with per-project memoization
  // so updating one project's PR detail or policy rebuilds only that project (O(M), not O(P * M)).
  const {
    allQueueItems,
    projectItemCounts,
    projectReviewCounts,
    projectLastActivityAt,
    totalProjectItemCount,
    failedProjects,
  } = useMemo(() => {
    const items: FactoryQueueItem[] = [];
    const counts = new Map<string, number>();
    const reviewCounts = new Map<string, number>();
    const lastActivity = new Map<string, number>();
    const failed: { projectKey: string; label: string; error: string }[] = [];
    const cache = projectQueueCacheRef.current;
    const activeKeys = new Set<string>();
    const hasAutopilot = Boolean(props.autopilot);
    let total = 0;

    for (const project of props.projects) {
      activeKeys.add(project.key);
      const entry = fleet.entriesByProject.get(project.key);
      const projectLocals = localItemsByProject.get(project.key);
      const reportEmpty = !project.isGitRepository || Boolean(project.origin)
        || (!prePrReadState.error && prePrReadState.readProjectKeys?.has(project.key));
      if (entry?.error) {
        failed.push({ projectKey: project.key, label: project.label, error: entry.error });
      }
      if (!entry?.inventory && !entry?.branch && (!projectLocals || projectLocals.length === 0)) {
        if (reportEmpty && project.isGitRepository && !project.origin) counts.set(project.key, 0);
        reviewCounts.set(project.key, 0);
        cache.delete(project.key);
        continue;
      }
      const ap = autopilotSnapshots[project.key];
      const cached = cache.get(project.key);
      if (
        cached
        && cached.project === project
        && cached.entry === entry
        && cached.ap === ap
        && cached.locals === projectLocals
        && cached.hasAutopilot === hasAutopilot
      ) {
        for (const item of cached.items) items.push(item);
        if (cached.rowCount || reportEmpty) counts.set(project.key, cached.rowCount);
        total += cached.rowCount;
        reviewCounts.set(project.key, cached.reviewCount);
        if (cached.latestUpdatedAt > 0) lastActivity.set(project.key, cached.latestUpdatedAt);
        continue;
      }

      const evidenceMap = new Map<number, FactoryEvidenceSnapshot>();
      if (entry) {
        for (const [prNum, detail] of entry.details) {
          if (detail.evidence) evidenceMap.set(prNum, detail.evidence);
        }
      }
      const prRows = entry && (entry.inventory || entry.branch)
        ? factoryRows(
          entry.inventory,
          entry.branch,
          evidenceMap,
          ap?.runs ?? [],
          ap?.linkedThreadsByPrUrl ?? {},
        )
        : [];
      const localRows = (projectLocals ?? []).map(localItemToFactoryRow);
      const projectRows = [...prRows, ...localRows];
      if (projectRows.length || reportEmpty) counts.set(project.key, projectRows.length);
      total += projectRows.length;
      const repoSlug = entry?.repository
        ? `${entry.repository.owner}/${entry.repository.name}`
        : project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined;

      const waitingOnPrs = factoryRowsWaitingOnHumanPrs(prRows);
      const projectItems: FactoryQueueItem[] = [];
      let projectReviews = 0;
      let latestUpdatedAt = 0;
      for (const row of projectRows) {
        const prNum = row.pr?.number;
        const detail = prNum !== undefined ? entry?.details.get(prNum) : undefined;
        const item = buildFactoryQueueItem({
          projectKey: project.key,
          projectLabel: project.label,
          repositorySlug: repoSlug,
          row,
          evidence: detail?.evidence ?? row.evidence,
          change: detail?.change,
          body: detail?.change?.body,
          policyAlwaysHumanMatches: row.run?.seats?.alwaysHumanMatches,
          alwaysHumanPatterns: ap?.policy?.seats?.alwaysHuman,
          requireExactHeadReview: ap?.policy?.review?.coverage === "exact_head",
          riskRouting: ap?.policy?.riskRouting,
          policyPending: Boolean(hasAutopilot && !ap?.policy),
          waitingOnPr: prNum !== undefined && !row.localItem ? waitingOnPrs.get(prNum) : undefined,
        });
        projectItems.push(item);
        items.push(item);
        if (item.section === "ready" || item.section === "needs_you") {
          projectReviews += 1;
        }
        const updatedAt = row.localItem?.lastActivityAt ?? row.pr?.activity?.updatedAt ?? row.run?.updatedAt ?? 0;
        if (updatedAt > latestUpdatedAt) latestUpdatedAt = updatedAt;
      }
      cache.set(project.key, {
        project,
        entry,
        ap,
        locals: projectLocals,
        hasAutopilot,
        items: projectItems,
        rowCount: projectRows.length,
        reviewCount: projectReviews,
        latestUpdatedAt,
      });
      reviewCounts.set(project.key, projectReviews);
      if (latestUpdatedAt > 0) lastActivity.set(project.key, latestUpdatedAt);
    }

    for (const cachedKey of cache.keys()) {
      if (!activeKeys.has(cachedKey)) cache.delete(cachedKey);
    }

    return {
      allQueueItems: items,
      projectItemCounts: counts,
      projectReviewCounts: reviewCounts,
      projectLastActivityAt: lastActivity,
      totalProjectItemCount: total,
      failedProjects: failed,
    };
  }, [autopilotSnapshots, fleet.entriesByProject, localItemsByProject, prePrReadState.error, prePrReadState.readProjectKeys, props.autopilot, props.projects]);

  const allQueueItemsRef = useRef(allQueueItems);
  allQueueItemsRef.current = allQueueItems;

  const projectReadErrors = useMemo(
    () => new Map(failedProjects.map((failure) => [failure.projectKey, failure.error])),
    [failedProjects],
  );

  const scopedQueueItems = useMemo(() => {
    if (activeSelectedKeys) {
      return allQueueItems.filter((item) => activeSelectedKeys.has(item.projectKey));
    }
    return activeScope === "all"
      ? allQueueItems
      : allQueueItems.filter((item) => item.projectKey === activeScope);
  }, [activeScope, activeSelectedKeys, allQueueItems]);

  // Open PRs that are not Factory items. The owner already filtered them out of
  // the queue; here they are only counted and offered for an explicit import.
  const remotePrCount = useMemo(() => {
    let total = 0;
    for (const project of scopedProjects) {
      total += fleet.entriesByProject.get(project.key)?.inventory?.remotePullRequests?.length ?? 0;
    }
    return total;
  }, [fleet.entriesByProject, scopedProjects]);

  const snoozeRepoKeyForItem = useCallback((item: FactoryQueueItem): string | undefined => {
    const fromUrl = item.row.pr?.url ? canonicalRepositoryKeyFromPrUrl(item.row.pr.url) : undefined;
    if (fromUrl) return normalizeFactoryQueueSnoozeRepositoryKey(fromUrl);
    if (item.repositorySlug) return normalizeFactoryQueueSnoozeRepositoryKey(`github.com/${item.repositorySlug}`);
    return undefined;
  }, []);

  const mergedRuntimeById = useMemo<Record<string, FactoryQueueRuntimeEntry | undefined>>(() => {
    const merged: Record<string, FactoryQueueRuntimeEntry | undefined> = { ...runtimeById };
    for (const item of scopedQueueItems) {
      if (merged[item.id] !== undefined) continue;
      const prNumber = item.row.pr?.number;
      const repoKey = prNumber !== undefined ? snoozeRepoKeyForItem(item) : undefined;
      if (!repoKey || prNumber === undefined) continue;
      const persisted = persistedSnoozesByKey.get(factoryQueueSnoozeKey(repoKey, prNumber));
      if (!persisted) continue;
      if (!isFactoryQueueSnoozeActive(persisted, item.headOid, snoozeClockNow)) continue;
      merged[item.id] = {
        phase: "snoozed",
        snoozedHeadOid: persisted.headOid,
        snoozedUntil: persisted.snoozedUntil,
        tombLabel: "Snoozed until head changes",
      };
    }
    return merged;
  }, [persistedSnoozesByKey, runtimeById, scopedQueueItems, snoozeClockNow, snoozeRepoKeyForItem]);

  // Wake expired snoozes automatically at the earliest snoozedUntil boundary (zero polling, zero SQLite writes).
  useEffect(() => {
    let earliest: number | undefined;
    for (const entry of Object.values(mergedRuntimeById)) {
      if (entry?.phase === "snoozed" && entry.snoozedUntil !== undefined && entry.snoozedUntil > snoozeClockNow) {
        if (earliest === undefined || entry.snoozedUntil < earliest) earliest = entry.snoozedUntil;
      }
    }
    if (earliest === undefined) return;
    const delayMs = Math.max(50, Math.min(earliest - Date.now() + 50, 2_147_483_647));
    const timer = window.setTimeout(() => setSnoozeClockNow(Date.now()), delayMs);
    return () => window.clearTimeout(timer);
  }, [mergedRuntimeById, snoozeClockNow]);

  const partition = useMemo(
    () => partitionFactoryQueue(scopedQueueItems, mergedRuntimeById, pinnedRailOrder, snoozeClockNow),
    [mergedRuntimeById, pinnedRailOrder, scopedQueueItems, snoozeClockNow],
  );

  const scopedRows = useMemo(() => scopedQueueItems.map(projectQueueItemToBoardRow), [scopedQueueItems]);
  const itemById = useMemo(() => new Map(scopedQueueItems.map((item) => [item.id, item])), [scopedQueueItems]);
  const itemByRowKey = useMemo(() => new Map(scopedQueueItems.map((item) => [item.row.key, item])), [scopedQueueItems]);
  const projectLabelsByRowKey = useMemo(() => {
    const map = new Map<string, string>();
    if (activeScope === "all") {
      for (const item of scopedQueueItems) {
        map.set(item.row.key, item.projectLabel);
      }
    }
    return map;
  }, [activeScope, scopedQueueItems]);

  const prSummaries = useMemo(() => factoryPrSummaries(scopedRows), [scopedRows]);
  const prObservedAtByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of scopedQueueItems) {
      const pr = item.row.pr;
      if (!pr) continue;
      const key = factoryPrKey(pr.url);
      if (!key) continue;
      const entry = fleet.entriesByProject.get(item.projectKey);
      const observedAt = Math.max(
        entry?.details.get(pr.number)?.observedAt ?? 0,
        entry?.inventory?.authority.observedAt ?? 0,
      );
      map.set(key, observedAt);
    }
    return map;
  }, [fleet.entriesByProject, scopedQueueItems]);

  const prStatusStoreInitializedRef = useRef(false);
  if (!prStatusStoreInitializedRef.current) {
    prStatusStoreInitializedRef.current = true;
    prStatusStore.updateBoard(prSummaries, 0, prObservedAtByKey);
  }
  useLayoutEffect(() => {
    prStatusStore.updateBoard(prSummaries, 0, prObservedAtByKey);
  }, [prObservedAtByKey, prStatusStore, prSummaries]);

  const federationTodos = useFactoryFederationTodos({
    api: api ?? undefined,
    project: singleProject ?? primaryProject,
    boardRepositoryKey: singleProject
      ? fleet.entriesByProject.get(singleProject.key)?.repository?.repositoryKey
      : undefined,
    handoffs,
    rows: scopedRows,
    worktreeFolderRevision,
  });

  const backendCatalogs = useFactoryBackendCatalogs({
    api: api ?? undefined,
    enabled: Boolean(api?.startReview || props.overlay === "policy" || props.overlay === "brief"),
    rows: scopedRows,
    localInstanceId: federationTodos.localInstanceId,
  });

  const autopilotBackendOptions = useMemo(() => {
    const localBackends = backendCatalogs.local;
    if (!localBackends || localBackends.length === 0) return undefined;
    const hostSuffix = federationTodos.localMachineLabel?.trim();
    const available = localBackends
      .filter((entry) => entry.available)
      .map((entry) => ({
        value: entry.kind,
        label: hostSuffix ? `${entry.label} · ${hostSuffix}` : entry.label,
      }));
    return available.length > 0 ? available : undefined;
  }, [backendCatalogs.local, federationTodos.localMachineLabel]);

  const referenceNow = useMemo(() => {
    let latest = 0;
    for (const project of scopedProjects) {
      const observed = fleet.entriesByProject.get(project.key)?.inventory?.authority.observedAt;
      if (observed && observed > latest) latest = observed;
    }
    return latest > 0 ? latest : snoozeClockNow;
  }, [fleet.entriesByProject, scopedProjects, snoozeClockNow]);

  const hideBots = Boolean(hideBotsByScope[activeScope]);

  const handleToggleHideBots = useCallback((nextHide: boolean) => {
    setHideBotsByScope((prev) => {
      const next = { ...prev, [activeScope]: nextHide };
      writeFactoryViewPreferences({ hideBotsByScope: next });
      return next;
    });
  }, [activeScope]);

  const [showQuiet, setShowQuiet] = useState(false);
  const needsGroups = useMemo(
    () => groupFactoryRailNeeds(partition.needs, mergedRuntimeById, hideBots, referenceNow, snoozeClockNow),
    [partition.needs, mergedRuntimeById, hideBots, referenceNow, snoozeClockNow],
  );
  const visibleRailOrder = useMemo(
    () => [...partition.ready, ...needsGroups.visibleNeeds],
    [partition.ready, needsGroups],
  );
  const selectableRail = useMemo(
    () => [...visibleRailOrder, ...(showQuiet ? needsGroups.quietNeeds : []), ...partition.prePr],
    [visibleRailOrder, showQuiet, needsGroups.quietNeeds, partition.prePr],
  );
  const railItemById = useMemo(() => new Map(selectableRail.map((item) => [item.id, item])), [selectableRail]);

  const hasMultipleVisibleRepos = useMemo(() => {
    const repos = new Set<string>();
    for (const item of scopedQueueItems) {
      if (item.section === "ready" || item.section === "needs_you") {
        repos.add(item.projectKey);
        if (repos.size > 1) return true;
      }
    }
    return false;
  }, [scopedQueueItems]);

  const openQueueCount = useMemo(
    () => visibleRailOrder.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow)?.phase)).length,
    [mergedRuntimeById, snoozeClockNow, visibleRailOrder],
  );

  const openReadyItems = useMemo(
    () => partition.ready.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow)?.phase)),
    [mergedRuntimeById, partition.ready, snoozeClockNow],
  );

  const factoryThreadStalenessByKey = useMemo<ReadonlyMap<string, ThreadTodoStalenessThreadContext>>(() => {
    const map = new Map<string, { threadKey: string; running: boolean; prs: ThreadTodoStalenessPrSummary[] }>();
    for (const item of allQueueItems) {
      const pr = item.row.pr;
      if (!pr) continue;
      const prSummary: ThreadTodoStalenessPrSummary = {
        number: pr.number,
        lifecycleState: pr.lifecycle,
        url: pr.url,
      };
      for (const linked of pr.localState?.threads ?? []) {
        const parsed = parseThreadUrl(linked.threadRef);
        if (!parsed?.backend) continue;
        const key = parsed.instanceId
          ? federatedThreadIdentityKey({
              backend: parsed.backend,
              threadId: parsed.threadId,
              target: { scope: "remote", instanceId: parsed.instanceId },
            })
          : buildThreadIdentityKey(parsed.backend, parsed.threadId);
        const existing = map.get(key);
        if (existing) {
          existing.prs.push(prSummary);
          existing.running = existing.running || linked.running;
        } else {
          map.set(key, { threadKey: key, running: linked.running, prs: [prSummary] });
        }
      }
    }
    return map;
  }, [allQueueItems]);

  const backlogTodos = useMemo(() => {
    let source: readonly ThreadTodo[];
    if (activeScope !== "all") {
      source = federationTodos.projectTodos;
    } else if (scopedProjects.length === 0) {
      source = [];
    } else {
      const allOpen = federationTodos.sharedTodos.todos ?? [];
      const seen = new Set<string>();
      const matched: ThreadTodo[] = [];
      for (const project of scopedProjects) {
        const entry = fleet.entriesByProject.get(project.key);
        const repoKeys = collectCanonicalRepositoryKeys({
          repositoryKey: project.repositoryKey ?? entry?.repository?.repositoryKey,
          repositoryKeys: project.repositoryKeys,
          origin: project.origin,
        });
        for (const card of filterProjectDecisionTodos(allOpen, {
          projectKey: project.key,
          projectRepositoryKeys: repoKeys,
          recent: handoffs,
          rows: scopedRows,
        }) ?? []) {
          if (seen.has(card.id)) continue;
          seen.add(card.id);
          matched.push(card);
        }
      }
      source = matched;
    }
    return source.filter((todo) => (!todo.status || todo.status === "open") && todo.action?.type !== "merge_pull_request");
  }, [activeScope, federationTodos.projectTodos, federationTodos.sharedTodos.todos, fleet.entriesByProject, handoffs, scopedProjects, scopedRows]);
  const backlogStaleness = useMemo(
    () => partitionThreadTodosByStaleness(backlogTodos, factoryThreadStalenessByKey, {
      now: Date.now(),
      keepActiveIds: staleTodoKeepActiveIds,
    }),
    [backlogTodos, factoryThreadStalenessByKey, staleTodoKeepActiveIds],
  );
  const deliveryLoopOpenCount = useMemo(
    () => countOpenDeliveryLoopIssues(
      scopedDeliveryLoopSnapshots,
      new Set(backlogTodos.map((todo) => todo.id)),
    ),
    [backlogTodos, scopedDeliveryLoopSnapshots],
  );
  const backlogCount = backlogStaleness.active.length + deliveryLoopOpenCount;
  const initialDreamingScope = useMemo(() => dreamingScope(props.projects, scopeFilter), [props.projects, scopeFilter]);
  const scopeIdentity = JSON.stringify([scopeFilter, initialDreamingScope]);
  const [savedScan, setSavedScan] = useState<{
    scope: string; receipt?: DreamingScan; failed?: boolean; schedules?: ScopedSchedule[];
  }>();
  // Read only saved status and its bounded schedule inventory before visiting. A burst of
  // to-do events coalesces, and a stale request cannot replace a new scope.
  useEffect(() => {
    if (visitedDreaming || initialDreamingScope === undefined || !api?.dreaming) return;
    let active = true;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const ticket = ++revision;
      try {
        const status = await api.dreaming!({ action: "status" });
        if (!active || revision !== ticket) return;
        const receipt = latestDreamingScan(status, initialDreamingScope || undefined);
        const inventory = receipt && await readScheduleInventory(api).catch(() => undefined);
        if (active && revision === ticket) setSavedScan({ scope: scopeIdentity, receipt, schedules: inventory?.schedules,
          failed: receipt && newerFailure(receipt, status.last) });
      } catch {
        if (active && revision === ticket) setSavedScan(last => last && { ...last, failed: true });
      }
    };
    void read();
    const unsubscribe = api.onThreadTodosChanged?.(() => {
      clearTimeout(timer);
      timer = setTimeout(() => void read(), 300);
    });
    return () => { active = false; clearTimeout(timer); unsubscribe?.(); };
  }, [api, initialDreamingScope, scopeIdentity, visitedDreaming]);
  const savedBadge = !visitedDreaming && savedScan?.scope === scopeIdentity && savedScan.receipt
    ? dreamingScanLabel(savedScan.receipt, Date.now(), savedScan.failed, savedScan.schedules) : undefined;

  const receiptCandidates = useMemo<FactoryReceiptMatchCandidate[]>(() => (
    scopedQueueItems.map((item) => ({
      id: item.id,
      projectKey: item.projectKey,
      section: item.section,
      prNumber: item.row.pr?.number,
      prUrl: item.row.pr?.url,
      localThreadRef: item.localItem?.threadRef,
      localHasPendingContinuation: Boolean(item.localItem?.continuation),
      localAgentRunning: Boolean(item.localItem?.agentRunning),
    }))
  ), [scopedQueueItems]);

  const railItemIdSet = useMemo(() => new Set(selectableRail.map((item) => item.id)), [selectableRail]);

  const acceptedReceiptResolution = useMemo<FactoryAcceptedActionResolution | undefined>(() => {
    if (!acceptedActionReceipt) return undefined;
    return resolveAcceptedActionReceipt(acceptedActionReceipt, receiptCandidates, railItemIdSet);
  }, [acceptedActionReceipt, railItemIdSet, receiptCandidates]);

  useEffect(() => {
    if (!acceptedActionReceipt) return;
    if (!projectByKey.has(acceptedActionReceipt.projectKey)) {
      setAcceptedActionReceipt(undefined);
      return;
    }
    if (!acceptedReceiptResolution) return;
    if (homeView === "board") {
      if (
        acceptedReceiptResolution.status === "materialized_in_rail"
        || acceptedReceiptResolution.status === "materialized_in_board"
      ) {
        setBoardSelectedRowKey(acceptedReceiptResolution.targetItemId);
        setAcceptedActionReceipt(undefined);
      }
      return;
    }
    if (acceptedReceiptResolution.status === "materialized_in_rail") {
      setSelectedQueueId(acceptedReceiptResolution.targetItemId);
      setAcceptedActionReceipt(undefined);
    }
  }, [acceptedActionReceipt, acceptedReceiptResolution, homeView, projectByKey]);

  const receiptHoldsQueueDrawer = shouldReceiptHoldQueueDrawer({
    receipt: acceptedActionReceipt,
    resolution: acceptedReceiptResolution,
    scopedProjectKeys: scopedProjectKeySet,
    selectedQueueId,
    hasSelectedInRail: Boolean(selectedQueueId && railItemById.has(selectedQueueId)),
  });

  const receiptHoldsBoardDrawer = shouldReceiptHoldBoardDrawer({
    receipt: acceptedActionReceipt,
    scopedProjectKeys: scopedProjectKeySet,
    boardSelectedRowKey,
  });

  const primaryRepoKey = primaryProject ? projectRepositoryKey(primaryProject) : undefined;
  const setupPolicy = primaryRepoKey ? federationPoliciesByRepo[primaryRepoKey] : undefined;
  const setupPeer = remoteModeOwner(primaryProject, setupPolicy)?.host;
  const manageInPeers = primaryProject?.remoteOnly && (!setupPeer || !canEditPeerMode(setupPeer));
  const setupSnapshot = primaryProject && !primaryProject.remoteOnly ? autopilotSnapshots[primaryProject.key] : undefined;
  const fleetProjects = useMemo(() => machinesProjects(props.projects), [props.projects]);

  const primaryPrTiming = useMemo<"early" | "late">(() => {
    if (!primaryProject || !workflowLibrary?.assignments || !Array.isArray(workflowLibrary.workflows)) {
      return "early";
    }
    const resolved = resolveEffectiveProjectWorkflow(primaryProject.key, workflowLibrary);
    return resolved.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID ? "late" : "early";
  }, [primaryProject, workflowLibrary]);
  const primaryLocalOnly = Boolean(primaryProject?.isGitRepository && !primaryProject.origin);
  const primaryRepoWorkflow = primaryProjectKey ? autopilotSnapshots[primaryProjectKey]?.policy.workflow : undefined;
  const projectWorkflowLibrary = useMemo<FactoryWorkflowLibrarySnapshot>(() =>
    workflowLibrary?.assignments && Array.isArray(workflowLibrary.workflows)
      ? workflowLibrary : { assignments: {}, workflows: [], snippets: [] }, [workflowLibrary]);
  const resolvePrimaryOpenPr = (ceiling?: FactoryOpenPrAuthority) => {
    if (!primaryProjectKey) return "ask";
    const scoped = ceiling ? withProjectOpenPrAuthority(projectWorkflowLibrary, primaryProjectKey, ceiling) : projectWorkflowLibrary;
    return factoryOpenPrAuthority(resolveEffectiveProjectWorkflow(primaryProjectKey, scoped, primaryRepoWorkflow).steps.find((step) => step.kind === "open_pr"));
  };
  const primaryOpenPr = primaryProject?.origin && !primaryProject.remoteOnly ? resolvePrimaryOpenPr() : undefined;
  const primaryWorkflowRevision = useMemo(() => {
    if (!primaryProjectKey) return undefined;
    const { workflowId, baseWorkflow, steps } = resolveEffectiveProjectWorkflow(
      primaryProjectKey, projectWorkflowLibrary, primaryRepoWorkflow, primaryLocalOnly,
    );
    return JSON.stringify([workflowId, baseWorkflow?.revision, steps]);
  }, [primaryLocalOnly, primaryProjectKey, primaryRepoWorkflow, projectWorkflowLibrary]);

  const [setupSaving, setSetupSaving] = useState(false);
  const [initialPolicySection, setInitialPolicySection] = useState<"capacity" | "backend" | "mode">();
  const [launchProjectKey, setLaunchProjectKey] = useState<string>();
  function openLaunchSetup(key?: string) {
    props.confirmLeave(() => {
      setLaunchProjectKey(key);
      props.setOverlay("launch");
    });
  }
  const primaryProjectKeyRef = useRef(primaryProjectKey);
  primaryProjectKeyRef.current = primaryProjectKey;

  // Prune read-health entries for removed or untracked projects so toolbar never sticks in failed state.
  useEffect(() => {
    readHealth.pruneProjects(new Set(props.projects.map((p) => p.key)));
  }, [props.projects, readHealth.pruneProjects]);

  const guided = useFactoryGuidedWorkspace({
    primaryProject,
    localMachineLabel: federationTodos.localMachineLabel,
    autopilotSnapshot: primaryProjectKey ? autopilotSnapshots[primaryProjectKey] : undefined,
    deliveryLoopSnapshot: primaryDeliveryLoopSnapshot,
    federationPolicy: primaryRepoKey ? federationPoliciesByRepo[primaryRepoKey] : undefined,
    fleetEntry: primaryProjectKey ? fleet.entriesByProject.get(primaryProjectKey) : undefined,
    localItems,
    queueItems: scopedQueueItems,
    readHealth: readHealth.health,
    readHealthBySource: readHealth.sourcesById,
    attemptsByItem: actionReceipts.attemptsByItem,
    prTiming: primaryPrTiming,
    workflowRevision: primaryWorkflowRevision,
    openPrAuthority: primaryOpenPr,
    trackingError: props.adding?.error,
  });

  // Keep titlebar Setup pill in sync with primary project's setup progress (§3.1).
  const onTitlebarSetupChange = props.onTitlebarSetupChange;
  useEffect(() => {
    if (!onTitlebarSetupChange) return;
    if (!primaryProject || !guided.setupProgress || guided.setupProgress.doneCount >= guided.setupProgress.steps.length) {
      onTitlebarSetupChange(undefined);
      return;
    }
    const nextStepId = guided.setupProgress.steps.find((s) => s.state !== "done")?.id ?? "track";
    onTitlebarSetupChange({
      progress: guided.setupProgress,
      projectName: primaryProject.label,
      onOpen: () => {
        guided.reopenSetup(primaryProject.key);
        setSelectedReceiptId(undefined);
        setSelectedProblemKey(undefined);
        setSelectedSetupStep(nextStepId);
        setHomeView("queue");
      },
    });
    return () => onTitlebarSetupChange(undefined);
  }, [guided.reopenSetup, guided.setupProgress, onTitlebarSetupChange, primaryProject]);

  const queueIsEmpty = partition.ready.length === 0
    && needsGroups.visibleNeeds.length === 0
    && needsGroups.quietNeeds.length === 0
    && needsGroups.botNeedsCount === 0
    && partition.prePr.length === 0;
  const setupIncomplete = guided.setupProgress && guided.setupProgress.doneCount < guided.setupProgress.steps.length;
  const visibleSetupStep = selectedSetupStep === "first-work" && !setupIncomplete ? undefined : selectedSetupStep;
  const autoSetupStep = queueIsEmpty && setupIncomplete
    ? (visibleSetupStep ?? guided.setupProgress?.steps.find((step) => step.state !== "done")?.id ?? "track")
    : visibleSetupStep;
  useEffect(() => {
    if (autoSetupStep !== "workflow") return;
    const refreshSetup = () => setAutopilotRefreshNonce((n) => n + 1);
    window.addEventListener("focus", refreshSetup);
    return () => window.removeEventListener("focus", refreshSetup);
  }, [autoSetupStep]);
  const connectedTrackerRef = useRef<{ projectKey: string; ids: Set<string> } | undefined>(undefined);
  const [trackerReturnReceipt, setTrackerReturnReceipt] = useState<{ projectKey: string; text: string }>();
  useEffect(() => {
    if (!primaryProjectKey || !primaryDeliveryLoopSnapshot || autoSetupStep !== "workflow") return;
    const trackers = guided.setupIntakeSources.filter((source) =>
      source.connected && (source.kind === "linear" || source.kind === "atlassian"));
    const previous = connectedTrackerRef.current;
    connectedTrackerRef.current = { projectKey: primaryProjectKey, ids: new Set(trackers.map((source) => source.id)) };
    if (previous?.projectKey !== primaryProjectKey) return;
    const connected = trackers.filter((source) => !previous.ids.has(source.id));
    if (connected.length > 0) {
      setTrackerReturnReceipt({ projectKey: primaryProjectKey, text: `${connected.map((source) => source.label).join(" and ")} connected · back to step 2` });
    }
  }, [autoSetupStep, guided.setupIntakeSources, primaryDeliveryLoopSnapshot, primaryProjectKey]);

  const availableItemIds = useMemo(() => new Set(railItemById.keys()), [railItemById]);
  const availableProblemKeys = useMemo(() => new Set(guided.problems.map((p) => p.key)), [guided.problems]);

  // Scope-fence receipts so an action receipt from Repo A (including one restored from
  // sessionStorage after reload) never hijacks Repo B's Queue drawer.
  const resolveReceiptProjectKey = useCallback((receipt: FactoryActionReceiptModel): string | undefined => {
    const metaKey = receiptMetaByIdRef.current.get(receipt.id)?.projectKey;
    if (metaKey) return metaKey;
    const targetId = receipt.result?.itemId ?? receipt.itemId;
    if (targetId) {
      const sep = targetId.indexOf("::");
      if (sep > 0) return targetId.slice(0, sep);
    }
    if (receipt.actionKey.startsWith("golive:")) {
      return receipt.actionKey.slice("golive:".length) || undefined;
    }
    return undefined;
  }, []);

  const scopedActionReceipts = useMemo(() => (
    actionReceipts.receipts.filter((receipt) => {
      const projectKey = resolveReceiptProjectKey(receipt);
      return !projectKey || scopedProjectKeySet.has(projectKey);
    })
  ), [actionReceipts.receipts, resolveReceiptProjectKey, scopedProjectKeySet]);

  const effectiveSelectedReceiptId = useMemo(() => {
    if (!selectedReceiptId) return undefined;
    const receipt = actionReceipts.receipts.find((r) => r.id === selectedReceiptId);
    const projectKey = receipt
      ? resolveReceiptProjectKey(receipt)
      : receiptMetaByIdRef.current.get(selectedReceiptId)?.projectKey;
    if (projectKey && !scopedProjectKeySet.has(projectKey)) return undefined;
    return selectedReceiptId;
  }, [actionReceipts.receipts, resolveReceiptProjectKey, scopedProjectKeySet, selectedReceiptId]);

  // Resolve selection without blindly hijacking to selectableRail[0] while a receipt,
  // Stuck problem, or setup step is active (§6.1).
  const explicitSelection = effectiveSelectedReceiptId
    ? ({ kind: "receipt", receiptId: effectiveSelectedReceiptId } as const)
    : selectedProblemKey
      ? ({ kind: "problem", problemKey: selectedProblemKey } as const)
      : autoSetupStep
        ? ({ kind: "setup", stepId: autoSetupStep } as const)
        : selectedQueueId
          ? ({ kind: "item", itemId: selectedQueueId } as const)
          : ({ kind: "none" } as const);

  const resolvedSelection = useMemo(() => resolveFactoryQueueSelection({
    explicitSelection,
    availableItemIds,
    pinnedReceipts: scopedActionReceipts,
    availableProblemKeys,
    activeSetupStep: autoSetupStep,
  }), [autoSetupStep, availableItemIds, availableProblemKeys, explicitSelection, scopedActionReceipts]);

  // Materialize pending ActionReceipts strictly when their canonical Queue/Board row appears.
  useEffect(() => {
    const entries = Object.values(pendingReceiptTargets);
    if (entries.length === 0) return;
    const receiptsById = new Map(actionReceipts.receipts.map((r) => [r.id, r]));
    const resolvedIds: string[] = [];
    for (const entry of entries) {
      const receipt = receiptsById.get(entry.receiptId);
      if (!receipt || receipt.state === "materialized" || receipt.state === "failed") {
        resolvedIds.push(entry.receiptId);
        continue;
      }
      const matched = resolveFactoryReceiptTargetItem(entry.target, allQueueItems);
      if (matched) {
        actionReceipts.materialize(entry.receiptId, {
          label: entry.resultLabel,
          itemId: matched.id,
        });
        resolvedIds.push(entry.receiptId);
      }
    }
    if (resolvedIds.length > 0) {
      setPendingReceiptTargets((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const id of resolvedIds) {
          if (id in next) {
            delete next[id];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [actionReceipts, allQueueItems, pendingReceiptTargets]);

  // If a pinned receipt materialized into a real rail item, move selection cleanly to that item (§6.2).
  useEffect(() => {
    if (effectiveSelectedReceiptId && resolvedSelection.kind === "item") {
      setSelectedReceiptId(undefined);
      setSelectedQueueId(resolvedSelection.itemId);
    }
  }, [effectiveSelectedReceiptId, resolvedSelection]);

  const activeSelectedReceipt = resolvedSelection.kind === "receipt"
    ? actionReceipts.receipts.find((r) => r.id === resolvedSelection.receiptId)
    : undefined;
  const activeSelectedProblem = resolvedSelection.kind === "problem"
    ? guided.problems.find((p) => p.key === resolvedSelection.problemKey)
    : selectedProblemKey && lastViewedProblem?.key === selectedProblemKey
      ? lastViewedProblem
      : undefined;
  const activeProblemIsResolved = Boolean(
    activeSelectedProblem
    && selectedProblemKey
    && !availableProblemKeys.has(selectedProblemKey),
  );
  const activeSetupStepPane = resolvedSelection.kind === "setup" ? resolvedSelection.stepId : undefined;

  // Keep selectedQueueId pointing at a valid rail item when no receipt/problem/setup holds selection.
  const activeQueueItem = (activeSelectedReceipt || activeSelectedProblem || activeSetupStepPane || receiptHoldsQueueDrawer)
    ? undefined
    : resolvedSelection.kind === "item"
      ? railItemById.get(resolvedSelection.itemId)
      : ((selectedQueueId ? railItemById.get(selectedQueueId) : undefined) ?? selectableRail[0]);

  const boardSelectedPrRef = useRef<{ projectKey: string; prNumber: number } | undefined>(undefined);
  const activeBoardItem = useMemo(() => {
    if (receiptHoldsBoardDrawer || !boardSelectedRowKey) return undefined;
    const exact = itemById.get(boardSelectedRowKey) ?? itemByRowKey.get(boardSelectedRowKey);
    if (exact) {
      if (exact.row.pr) {
        boardSelectedPrRef.current = { projectKey: exact.projectKey, prNumber: exact.row.pr.number };
      }
      return exact;
    }
    const fallback = boardSelectedPrRef.current;
    if (fallback) {
      return scopedQueueItems.find(
        (entry) => entry.projectKey === fallback.projectKey && entry.row.pr?.number === fallback.prNumber,
      );
    }
    return undefined;
  }, [boardSelectedRowKey, itemById, itemByRowKey, receiptHoldsBoardDrawer, scopedQueueItems]);
  const activeDrawerItem = homeView === "queue" ? activeQueueItem : homeView === "board" ? activeBoardItem : undefined;

  // Bind titlebar & Autopilot default project to the currently selected PR's project (never silently locked to first repo).
  const selectedPrProject = useMemo(
    () => (activeDrawerItem ? projectByKey.get(activeDrawerItem.projectKey) : undefined)
      ?? singleProject
      ?? primaryProject,
    [activeDrawerItem, primaryProject, projectByKey, singleProject],
  );
  const selectedPrAutopilotSnapshot = selectedPrProject ? autopilotSnapshots[selectedPrProject.key] : undefined;
  const anyTrackedAutopilotActive = useMemo(
    () => props.projects.some((project) => {
      const mode = autopilotSnapshots[project.key]?.policy.autopilot.mode;
      return Boolean(mode && mode !== "off");
    }),
    [autopilotSnapshots, props.projects],
  );

  useEffect(() => {
    props.onAutopilotSnapshot(selectedPrAutopilotSnapshot, anyTrackedAutopilotActive);
  }, [anyTrackedAutopilotActive, props.onAutopilotSnapshot, selectedPrAutopilotSnapshot]);

  // Reset Autopilot drawer project selector whenever the slide-over opens fresh or closes.
  const prevOverlayRef = useRef<FactoryOverlay>(props.overlay);
  useEffect(() => {
    if (props.overlay === "policy" && prevOverlayRef.current !== "policy") {
      setAutopilotSelectedKey(props.autopilotTargetProjectKey);
      setAutopilotSavedLabel(undefined);
      setAutopilotError(undefined);
    } else if (props.overlay !== "policy" && prevOverlayRef.current === "policy") {
      setInitialPolicySection(undefined);
      setAutopilotError(undefined);
    }
    prevOverlayRef.current = props.overlay;
  }, [props.autopilotTargetProjectKey, props.overlay]);

  const effectiveAutopilotProject = useMemo(
    () => (autopilotSelectedKey ? projectByKey.get(autopilotSelectedKey) : undefined)
      ?? selectedPrProject
      ?? primaryProject,
    [autopilotSelectedKey, primaryProject, projectByKey, selectedPrProject],
  );
  const effectiveAutopilotSnapshot = effectiveAutopilotProject
    ? autopilotSnapshots[effectiveAutopilotProject.key]
    : undefined;

  // Load merged cross-harness skills for whichever project is currently open in Autopilot or a local drawer.
  const skillLookupProjectKey = props.overlay === "policy"
    ? effectiveAutopilotProject?.key
    : activeDrawerItem?.localItem?.projectKey;
  useEffect(() => {
    const listSkills = api?.listFactoryProjectSkills;
    if (!listSkills || !skillLookupProjectKey) return undefined;
    if (skillsByProject[skillLookupProjectKey] !== undefined) return undefined;
    let active = true;
    void listSkills({ projectKey: skillLookupProjectKey }).then(
      (result) => {
        if (!active) return;
        setSkillsByProject((prev) => ({ ...prev, [skillLookupProjectKey]: result.skills }));
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [api?.listFactoryProjectSkills, skillLookupProjectKey, skillsByProject]);

  const configuredHarnesses = useMemo(() => {
    const localBackends = backendCatalogs.local ?? [];
    const available = localBackends.filter((entry) => entry.available).map((entry) => entry.kind);
    return available.length > 0 ? available : ["codex", "claude", "acp:antigravity"];
  }, [backendCatalogs.local]);

  const workflowSaveSeqRef = useRef(0);

  const handleSaveWorkflowLibrary = useCallback(async (next: FactoryWorkflowLibrarySnapshot): Promise<boolean> => {
    const saveLibrary = api?.saveFactoryWorkflowLibrary;
    if (!saveLibrary) return false;
    const seq = ++workflowSaveSeqRef.current;
    setAutopilotBusy(true);
    setAutopilotError(undefined);
    try {
      const saved = await saveLibrary(next);
      if (seq !== workflowSaveSeqRef.current) return false;
      setWorkflowLibrary(saved);
      setLocalRefreshNonce((n) => n + 1);
      const label = effectiveAutopilotProject?.label ?? "profile";
      setAutopilotSavedLabel(`✓ Saved workflow · ${label}`);
      return true;
    } catch (cause) {
      if (seq !== workflowSaveSeqRef.current) return false;
      setAutopilotError(cause instanceof Error ? cause.message : "Could not save workflow.");
      return false;
    } finally {
      if (seq === workflowSaveSeqRef.current) {
        setAutopilotBusy(false);
      }
    }
  }, [api?.saveFactoryWorkflowLibrary, effectiveAutopilotProject?.label]);

  const handleAdvanceLocalStep = useCallback(async (
    localItem: FactoryLocalItem,
    params: {
      stepId: string;
      override?: FactoryAdvanceLocalStepOverrideKind;
      commitMessage?: string;
      branchName?: string;
      draft?: boolean;
      approval?: FactoryAdvanceLocalStepRequestPayload["approval"];
      verifyRetry?: FactoryAdvanceLocalStepRequestPayload["verifyRetry"];
      landing?: FactoryAdvanceLocalStepRequestPayload["landing"];
    },
    existingReceipt?: FactoryActionReceiptModel,
  ) => {
    if (params.approval) {
      const current = allQueueItemsRef.current.find((item) =>
        item.projectKey === localItem.projectKey && item.localItem?.threadRef === localItem.threadRef)?.localItem;
      const request = current && launchApproval(current)?.request;
      const skip = params.override === "skip" && current?.disposition.nextStep?.step.kind === "prompt"
        && current.disposition.nextStep.status === "blocked" && params.stepId !== "investigate"
        && !current.disposition.pausedAfter && !current.disposition.stoppedTurn;
      if (existingReceipt || (localItem.peer && !params.verifyRetry) || params.draft || prePrReadState.loading || prePrReadState.error
        || (request && "verifyRetry" in request ? request.verifyRetry.failedAt : undefined) !== params.verifyRetry?.failedAt
        || !request || request.stepId !== params.stepId || (!skip && request.override !== params.override)
        || ("stoppedTurnId" in request.approval ? request.approval.stoppedTurnId : undefined) !== params.approval.stoppedTurnId
        || request.approval.headOid !== params.approval.headOid || request.approval.baseOid !== params.approval.baseOid
        || request.approval.policyKey !== params.approval.policyKey) {
        showToast("Refresh Factory and review the current evidence before approving.");
        return;
      }
    } else if (isPublicationWorkflow(localItem) && (localItem.peer || params.override !== "release_hold")) {
      showToast("Open the thread in Factory to inspect PR Late evidence before taking action.");
      return;
    }
    const advance = api?.advanceFactoryLocalStep;
    if (!advance) return;
    setLocalStepBusy(true);
    setLocalStepError(undefined);
    const stepEntry = localItem.plan.find((p) => p.step.id === params.stepId);
    const verb = params.approval?.stoppedTurnId ? "Accept stopped turn"
      : params.override === "continue_gate" ? "Continue workflow"
      : stepEntry?.step.kind === "open_pr" || params.override === "open_pr_now"
        ? "Open PR"
        : stepEntry?.step.kind === "commit"
          ? "Commit"
          : (stepEntry?.step.label ?? "Advance step");
    const ownerLabel = localItem.peer?.instanceLabel ?? guided.localHost.label;
    const canonicalItemId = factoryLocalQueueItemId(localItem);
    const actionKey = params.approval ? `workflow-approval:${canonicalItemId}:${params.stepId}` : `${canonicalItemId}:${params.stepId}`;
    const receipt = existingReceipt ?? actionReceipts.begin({
      actionKey,
      verb,
      retryPolicy: params.approval ? "review_evidence" : undefined,
      itemTitle: localItem.title,
      itemId: canonicalItemId,
    });
    receiptMetaByIdRef.current.set(receipt.id, {
      projectKey: localItem.projectKey,
      threadRef: localItem.threadRef,
    });
    if (!params.approval) {
      actionReceipts.registerRetryHandler(actionKey, (retriedReceipt) => (
        handleAdvanceLocalStep(localItem, params, retriedReceipt)
      ));
    }
    setSelectedSetupStep(undefined);
    setSelectedProblemKey(undefined);
    setSelectedReceiptId(receipt.id);
    try {
      const result = await advance({
        projectKey: localItem.projectKey,
        threadId: localItem.threadId,
        backend: localItem.backend,
        stepId: params.stepId,
        override: params.override,
        commitMessage: params.commitMessage,
        branchName: params.branchName,
        draft: params.draft,
        ...(params.approval && !localItem.peer ? { approval: params.approval } : {}),
        ...(params.verifyRetry ? { verifyRetry: params.verifyRetry } : {}),
        landing: params.landing,
        ...(localItem.peer?.instanceId ? { instanceId: localItem.peer.instanceId } : {}),
        ...(localItem.ownerProjectKey ? { ownerProjectKey: localItem.ownerProjectKey } : {}),
      });
      if (params.approval && result.action === "opening_pr") {
        actionReceipts.ack(receipt.id, ownerLabel, Date.now(), "Waiting for publication confirmation from the owner.");
        const target = {
          projectKey: localItem.projectKey,
          publication: { threadRef: localItem.threadRef, headOid: params.approval.headOid },
        };
        setPendingReceiptTargets((prev) => ({
          ...prev,
          [receipt.id]: { receiptId: receipt.id, resultLabel: "PR opened", target },
        }));
      } else if (result.prUrl || result.prNumber !== undefined || result.action === "open_pr" || result.action === "opened_pr") {
        const resolvedPrNumber = result.prNumber ?? parsePrNumberFromUrl(result.prUrl);
        const resultLabel = resolvedPrNumber !== undefined ? `PR #${resolvedPrNumber} opened` : "PR opened";
        const hasPrIdentifier = resolvedPrNumber !== undefined || Boolean(result.prUrl);
        receiptMetaByIdRef.current.set(receipt.id, {
          projectKey: localItem.projectKey,
          threadRef: localItem.threadRef,
          ...(resolvedPrNumber !== undefined ? { prNumber: resolvedPrNumber } : {}),
          ...(result.prUrl ? { prUrl: result.prUrl } : {}),
        });
        let matchedNow: FactoryQueueItem | undefined;
        if (hasPrIdentifier) {
          const prTarget: FactoryReceiptTargetSpec = {
            projectKey: localItem.projectKey,
            ...(resolvedPrNumber !== undefined ? { prNumber: resolvedPrNumber } : {}),
            ...(result.prUrl ? { prUrl: result.prUrl } : {}),
          };
          matchedNow = resolveFactoryReceiptTargetItem(prTarget, allQueueItemsRef.current);
          if (matchedNow) {
            actionReceipts.ack(receipt.id, ownerLabel);
            actionReceipts.materialize(receipt.id, { label: resultLabel, itemId: matchedNow.id });
          } else {
            actionReceipts.ack(
              receipt.id,
              ownerLabel,
              Date.now(),
              resolvedPrNumber !== undefined
                ? `PR #${resolvedPrNumber} opened · waiting for Queue projection.`
                : "PR opened · waiting for Queue projection.",
            );
            setPendingReceiptTargets((prev) => ({
              ...prev,
              [receipt.id]: { receiptId: receipt.id, resultLabel, target: prTarget },
            }));
          }
        } else {
          // Bare `open_pr` without PR number or URL cannot match a future pending target;
          // check for an already-projected linked PR row or materialize cleanly without itemId.
          matchedNow = allQueueItemsRef.current.find((item) => (
            item.projectKey === localItem.projectKey
            && !item.localItem
            && Boolean(item.row.pr || item.row.run?.prNumber)
            && Boolean(localItem.threadRef)
            && item.row.linkedThread?.threadRef === localItem.threadRef
          ));
          actionReceipts.ack(receipt.id, ownerLabel);
          actionReceipts.materialize(receipt.id, {
            label: resultLabel,
            ...(matchedNow ? { itemId: matchedNow.id } : {}),
          });
        }
        setAcceptedActionReceipt(buildOpenPrActionReceipt({
          localItem,
          prNumber: resolvedPrNumber,
          prUrl: result.prUrl,
        }));
        showToast(
          resolvedPrNumber !== undefined
            ? (matchedNow
              ? `Opened PR #${resolvedPrNumber} · selected`
              : `Opened PR #${resolvedPrNumber} · waiting for Queue`)
            : `Opened PR for ${localItem.branch || localItem.title}`,
        );
        const project = projectByKey.get(localItem.projectKey);
        if (project && online) {
          void fleet.readProjects([project], { refresh: true });
        }
      } else if (result.action === "landed_locally") {
        const method = params.landing?.method === "squash" ? "Squash merged into" : "Fast-forwarded";
        const label = `${method} ${localItem.baseBranch}${result.commit ? ` · ${result.commit.slice(0, 7)}` : ""}`;
        actionReceipts.ack(receipt.id, ownerLabel);
        actionReceipts.materialize(receipt.id, { label });
        showToast(label);
      } else {
        const resultLabel = result.action ? result.action.replace(/_/g, " ") : "Step completed";
        const localTarget: FactoryReceiptTargetSpec = {
          projectKey: localItem.projectKey,
          itemId: canonicalItemId,
          localThreadRef: localItem.threadRef,
        };
        const matchedNow = resolveFactoryReceiptTargetItem(localTarget, allQueueItemsRef.current);
        if (matchedNow) {
          actionReceipts.ack(receipt.id, ownerLabel);
          actionReceipts.materialize(receipt.id, {
            label: resultLabel,
            itemId: matchedNow.id,
          });
        } else {
          actionReceipts.ack(receipt.id, ownerLabel, Date.now(), `${resultLabel} · waiting for refreshed row.`);
          setPendingReceiptTargets((prev) => ({
            ...prev,
            [receipt.id]: { receiptId: receipt.id, resultLabel, target: localTarget },
          }));
        }
        if (result.action) {
          showToast(result.action === "turn_accepted"
            ? "Stopped turn accepted. Verify has not been retried."
            : `Updated workflow (${resultLabel})`);
        }
      }
      setLocalRefreshNonce((n) => n + 1);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not advance workflow step.";
      const isTimeout = /timed? ?out/i.test(message);
      actionReceipts.fail({
        id: receipt.id,
        failedAt: 1,
        code: isTimeout ? "timeout" : "transient",
        reason: message,
        createdNothing: !params.approval,
        diagnostics: {
          code: isTimeout ? "timeout" : "transient",
          lines: [
            `request ${params.stepId} receipt=${receipt.id} item=${canonicalItemId}`,
            `result failed error=${message}`,
          ],
        },
      });
      setLocalStepError(message);
      if (params.verifyRetry) setLocalRefreshNonce((n) => n + 1);
    } finally {
      setLocalStepBusy(false);
    }
  }, [actionReceipts, api?.advanceFactoryLocalStep, fleet, guided.localHost.label, online, prePrReadState.error, prePrReadState.loading, projectByKey, showToast]);

  const handleRunLaunchUxAction = useCallback(async (
    localItem: FactoryLocalItem,
    request: FactoryLaunchUxActionRequestPayload,
  ) => {
    const current = allQueueItemsRef.current.find((item) => (
      item.projectKey === localItem.projectKey && item.localItem?.threadRef === localItem.threadRef
    ))?.localItem;
    if (localItem.peer || prePrReadState.loading || prePrReadState.error || !matchesLaunchUxRequest(current, request)) {
      showToast("This branch changed. Review the current UX action before you approve it.");
      return;
    }
    const runUx = api?.runFactoryLaunchUxAction;
    if (!runUx) return;
    setLocalStepBusy(true);
    setLocalStepError(undefined);
    const canonicalItemId = factoryLocalQueueItemId(localItem);
    const verb = request.action === "restart_baseline"
      ? "Restart branch for UX design"
      : request.action === "start_design"
        ? "Approve UX design"
        : "Approve UX review";
    const ownerLabel = guided.localHost.label;
    const actionKey = `workflow-ux:${canonicalItemId}:${request.action}`;
    const receipt = actionReceipts.begin({
      actionKey,
      verb,
      retryPolicy: "review_evidence",
      itemTitle: localItem.title,
      itemId: canonicalItemId,
    });
    receiptMetaByIdRef.current.set(receipt.id, {
      projectKey: localItem.projectKey,
      threadRef: localItem.threadRef,
    });
    setSelectedSetupStep(undefined);
    setSelectedProblemKey(undefined);
    setSelectedReceiptId(receipt.id);
    try {
      const result = await runUx(request);
      const label = result.action === "restarted_baseline"
        ? `Restarted from ${result.headOid.slice(0, 10)} · earlier commits kept at ${result.preservedRef ?? "a local ref"}`
        : result.action === "ux_design_started"
          ? "UX design started in a Claude subthread"
          : "UX review started in the design subthread";
      actionReceipts.ack(receipt.id, ownerLabel);
      actionReceipts.materialize(receipt.id, { label, itemId: canonicalItemId });
      showToast(label);
      setLocalRefreshNonce((n) => n + 1);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not complete the UX action.";
      actionReceipts.fail({
        id: receipt.id,
        failedAt: 1,
        code: /timed? ?out/i.test(message) ? "timeout" : "transient",
        reason: message,
        createdNothing: false,
        diagnostics: {
          code: /timed? ?out/i.test(message) ? "timeout" : "transient",
          lines: [
            `request ux:${request.action} receipt=${receipt.id} item=${canonicalItemId}`,
            `result failed error=${message}`,
          ],
        },
      });
      setLocalStepError(message);
    } finally {
      setLocalStepBusy(false);
    }
  }, [actionReceipts, api?.runFactoryLaunchUxAction, guided.localHost.label, prePrReadState.error, prePrReadState.loading, showToast]);

  const handleControlContinuation = useCallback(async (
    localItem: FactoryLocalItem,
    params: {
      action: FactoryContinuationControlAction;
      prKey?: string;
      prNumber?: number;
      prUrl?: string;
      loopEnabled?: boolean;
    },
    existingReceipt?: FactoryActionReceiptModel,
  ) => {
    const control = api?.controlFactoryThreadContinuation;
    if (!control) return;
    setLocalStepBusy(true);
    setLocalStepError(undefined);
    const canonicalItemId = factoryLocalQueueItemId(localItem);
    const ownerLabel = localItem.peer?.instanceLabel ?? guided.localHost.label;
    const actionKey = `${canonicalItemId}:next_chunk`;
    const receipt = params.action === "dispatch"
      ? (existingReceipt ?? actionReceipts.begin({
        actionKey,
        verb: "Start next chunk",
        itemTitle: localItem.title,
        itemId: canonicalItemId,
      }))
      : undefined;
    if (receipt) {
      receiptMetaByIdRef.current.set(receipt.id, {
        projectKey: localItem.projectKey,
        threadRef: localItem.threadRef,
      });
      actionReceipts.registerRetryHandler(actionKey, (retriedReceipt) => (
        handleControlContinuation(localItem, params, retriedReceipt)
      ));
      setSelectedSetupStep(undefined);
      setSelectedProblemKey(undefined);
      setSelectedReceiptId(receipt.id);
    }
    try {
      const result = await control({
        projectKey: localItem.projectKey,
        backend: localItem.backend,
        threadId: localItem.threadId,
        action: params.action,
        ...(params.prKey ? { prKey: params.prKey } : {}),
        ...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
        ...(params.prUrl ? { prUrl: params.prUrl } : {}),
        ...(params.loopEnabled !== undefined ? { loopEnabled: params.loopEnabled } : {}),
        ...(localItem.peer?.instanceId ? { instanceId: localItem.peer.instanceId } : {}),
        ...(localItem.ownerProjectKey ? { ownerProjectKey: localItem.ownerProjectKey } : {}),
      });
      if (params.action === "dispatch") {
        if (result.status === "dispatched") {
          const mergedPrNumber = result.prNumber ?? params.prNumber ?? localItem.continuation?.mergedPr.prNumber;
          const resultLabel = mergedPrNumber !== undefined
            ? `Next chunk started after PR #${mergedPrNumber}`
            : "Next chunk started";
          const contTarget: FactoryReceiptTargetSpec = {
            projectKey: localItem.projectKey,
            itemId: canonicalItemId,
            localThreadRef: localItem.threadRef,
            requireRefreshedContinuation: true,
          };
          setAcceptedActionReceipt(buildNextChunkActionReceipt({
            localItem,
            mergedPrNumber,
            waveCount: result.waveCount,
            turnId: result.turnId,
          }));
          if (receipt) {
            const matchedNow = resolveFactoryReceiptTargetItem(contTarget, allQueueItemsRef.current);
            if (matchedNow) {
              actionReceipts.ack(receipt.id, ownerLabel);
              actionReceipts.materialize(receipt.id, {
                label: resultLabel,
                itemId: matchedNow.id,
              });
            } else {
              actionReceipts.ack(receipt.id, ownerLabel, Date.now(), `${resultLabel} · waiting for refreshed row.`);
              setPendingReceiptTargets((prev) => ({
                ...prev,
                [receipt.id]: { receiptId: receipt.id, resultLabel, target: contTarget },
              }));
            }
          }
          showToast(
            receipt && receipt.attempt > 1
              ? "Retry started next chunk · attempt 1 stays in its history"
              : result.prNumber
                ? `Started next chunk after PR #${result.prNumber}`
                : "Started next chunk",
          );
        } else if (result.status === "already_handled") {
          if (receipt) {
            actionReceipts.ack(receipt.id, ownerLabel);
            const matchedNow = resolveFactoryReceiptTargetItem(
              { projectKey: localItem.projectKey, itemId: canonicalItemId, localThreadRef: localItem.threadRef },
              allQueueItemsRef.current,
            );
            actionReceipts.materialize(receipt.id, {
              label: "Already started",
              ...(matchedNow ? { itemId: matchedNow.id } : {}),
            });
          }
          showToast("Next chunk was already started for this PR");
        } else if (result.status === "thread_busy") {
          if (receipt) {
            actionReceipts.ack(receipt.id, ownerLabel);
            actionReceipts.fail({
              id: receipt.id,
              failedAt: 2,
              code: "transient",
              reason: "Thread is already running a turn",
              createdNothing: true,
            });
          }
          showToast("Thread is already running a turn");
        } else if (result.status === "ineligible") {
          if (receipt) {
            actionReceipts.ack(receipt.id, ownerLabel);
            actionReceipts.fail({
              id: receipt.id,
              failedAt: 2,
              code: "transient",
              reason: "Thread is no longer eligible to start the next chunk",
              createdNothing: true,
            });
          }
          showToast("Thread is no longer eligible to start the next chunk");
        } else if (receipt) {
          actionReceipts.ack(receipt.id, ownerLabel);
          const matchedNow = resolveFactoryReceiptTargetItem(
            { projectKey: localItem.projectKey, itemId: canonicalItemId, localThreadRef: localItem.threadRef },
            allQueueItemsRef.current,
          );
          actionReceipts.materialize(receipt.id, {
            label: "Continuation updated",
            ...(matchedNow ? { itemId: matchedNow.id } : {}),
          });
        }
      } else if (params.action === "dismiss") {
        showToast(
          result.prNumber
            ? `Dismissed continuation for PR #${result.prNumber}`
            : "Dismissed continuation",
        );
      } else if (params.action === "set_loop") {
        showToast(params.loopEnabled ? "Enabled post-merge continuation loop" : "Disabled post-merge continuation loop");
      } else if (params.action === "pause") {
        showToast("Paused post-merge continuation for this thread");
      } else if (params.action === "resume") {
        showToast("Resumed post-merge continuation for this thread");
      }
      setLocalRefreshNonce((n) => n + 1);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not update post-merge continuation.";
      if (receipt) {
        const isTimeout = /timed? ?out/i.test(message);
        actionReceipts.fail({
          id: receipt.id,
          failedAt: 1,
          code: isTimeout ? "timeout" : "transient",
          reason: message,
          createdNothing: true,
          diagnostics: {
            code: isTimeout ? "timeout" : "transient",
            lines: [
              `request start_next_chunk receipt=${receipt.id} item=${canonicalItemId}`,
              `result failed error=${message}`,
            ],
          },
        });
      }
      setLocalStepError(message);
    } finally {
      setLocalStepBusy(false);
    }
  }, [actionReceipts, api?.controlFactoryThreadContinuation, guided.localHost.label, showToast]);

  // Auto-load PR detail (changed files + exact check receipts) for the selected item when missing.
  const activeDrawerKey = activeDrawerItem?.id;
  const prevAutoDetailKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (prevAutoDetailKeyRef.current !== activeDrawerKey) {
      prevAutoDetailKeyRef.current = activeDrawerKey;
      if (activeDrawerItem?.row.pr) {
        requestedPrDetailsRef.current.delete(`${activeDrawerItem.projectKey}#${activeDrawerItem.row.pr.number}`);
      }
    }
    if (!activeDrawerItem?.row.pr || !online || fleet.pending || fleet.isBusy()) return;
    const project = projectByKey.get(activeDrawerItem.projectKey);
    if (!project?.origin) return;
    const entry = fleet.entriesByProject.get(project.key);
    const prNumber = activeDrawerItem.row.pr.number;
    if (!entry?.inventory?.repository.id || entry.details.has(prNumber)) return;
    const detailKey = `${project.key}#${prNumber}`;
    if (requestedPrDetailsRef.current.has(detailKey)) return;
    requestedPrDetailsRef.current.add(detailKey);
    const startedGen = coverageGenRef.current;
    void fleet.readPrDetail({ project, prNumber }).then((ok) => {
      if (ok) {
        lastCoverageCoveredGenRef.current = Math.max(lastCoverageCoveredGenRef.current, startedGen);
        if (coverageGenRef.current === startedGen) {
          dirtyCoverageKeysRef.current.delete(project.key);
        }
      }
    });
  }, [activeDrawerItem, activeDrawerKey, fleet, online, projectByKey]);

  const patchRuntime = useCallback((id: string, patch: Partial<FactoryQueueRuntimeEntry>) => {
    setRuntimeById((prev) => ({
      ...prev,
      [id]: { phase: "idle", ...prev[id], ...patch },
    }));
  }, []);

  const mergedRuntimeRef = useRef(mergedRuntimeById);
  mergedRuntimeRef.current = mergedRuntimeById;

  const selectedReceiptIdRef = useRef(selectedReceiptId);
  selectedReceiptIdRef.current = selectedReceiptId;

  const scheduleAutoAdvance = useCallback((fromId: string) => {
    if (homeView !== "queue") return;
    // Never move selection while a pinned action receipt is selected (§6.1).
    if (selectedReceiptIdRef.current !== undefined) return;
    if (advanceTimerRef.current !== undefined) window.clearTimeout(advanceTimerRef.current);
    advanceTimerRef.current = window.setTimeout(() => {
      advanceTimerRef.current = undefined;
      if (selectedReceiptIdRef.current !== undefined) return;
      const nextId = nextOpenQueueItemId(partition.railOrder, mergedRuntimeRef.current, fromId);
      if (nextId) setSelectedQueueId(nextId);
    }, 700);
  }, [homeView, partition.railOrder]);

  const snoozeItem = useCallback((item: FactoryQueueItem) => {
    const now = Date.now();
    const snoozedUntil = now + DEFAULT_FACTORY_QUEUE_SNOOZE_MS;
    patchRuntime(item.id, {
      phase: "snoozed",
      snoozedHeadOid: item.headOid,
      snoozedUntil,
      tombLabel: "Snoozed until head changes",
    });
    const prNumber = item.row.pr?.number;
    const repoKey = prNumber !== undefined ? snoozeRepoKeyForItem(item) : undefined;
    if (repoKey && prNumber !== undefined && item.headOid) {
      const record: FactoryQueueSnoozeRecord = {
        repositoryKey: repoKey,
        prNumber,
        headOid: item.headOid,
        snoozedUntil,
        snoozedAt: now,
      };
      setPersistedSnoozesByKey((prev) => {
        const next = new Map(prev);
        next.set(factoryQueueSnoozeKey(repoKey, prNumber), record);
        return next;
      });
      void api?.snoozeFactoryPullRequest?.({
        repositoryKey: repoKey,
        prNumber,
        headOid: item.headOid,
        snoozedUntil,
      }).catch(() => undefined);
    }
    scheduleAutoAdvance(item.id);
  }, [api, patchRuntime, scheduleAutoAdvance, snoozeRepoKeyForItem]);

  const unsnoozeItem = useCallback((item: FactoryQueueItem) => {
    setRuntimeById((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    const prNumber = item.row.pr?.number;
    const repoKey = prNumber !== undefined ? snoozeRepoKeyForItem(item) : undefined;
    if (repoKey && prNumber !== undefined) {
      setPersistedSnoozesByKey((prev) => {
        const key = factoryQueueSnoozeKey(repoKey, prNumber);
        if (!prev.has(key)) return prev;
        const next = new Map(prev);
        next.delete(key);
        return next;
      });
      void api?.unsnoozeFactoryPullRequest?.({ repositoryKey: repoKey, prNumber }).catch(() => undefined);
    }
    showToast(prNumber !== undefined ? `Unsnoozed #${prNumber}` : "Unsnoozed");
  }, [api, showToast, snoozeRepoKeyForItem]);

  const clearArmed = useCallback((id?: string) => {
    if (armedTimerRef.current !== undefined) {
      window.clearTimeout(armedTimerRef.current);
      armedTimerRef.current = undefined;
    }
    if (!id) return;
    setRuntimeById((prev) => {
      const current = prev[id];
      if (current?.phase !== "armed") return prev;
      return { ...prev, [id]: { ...current, phase: "idle" } };
    });
  }, []);

  const handleSelectQueueItem = useCallback((id: string, fromPointer: boolean) => {
    if (activeQueueItem && activeQueueItem.id !== id) {
      clearArmed(activeQueueItem.id);
    }
    setAcceptedActionReceipt(undefined);
    setSelectedReceiptId(undefined);
    setSelectedProblemKey(undefined);
    setSelectedSetupStep(undefined);
    setSelectedQueueId(id);
    setNarrowPane("detail");
    setFeedbackOpen(false);
    // Lock rail ordering on first interaction so refreshes never shift items above selection.
    setPinnedRailOrder((prev) => prev ?? partition.railOrder.map((item) => item.id));
    if (fromPointer) {
      requestAnimationFrame(() => titleRef.current?.focus({ preventScroll: true }));
    }
  }, [activeQueueItem, clearArmed, partition.railOrder]);

  // Choosing a receipt, problem, or setup step in the Queue opens it.
  const lastRailSelectionRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const selection = selectedReceiptId !== undefined
      ? `receipt:${selectedReceiptId}`
      : selectedProblemKey !== undefined
        ? `problem:${selectedProblemKey}`
        : selectedSetupStep !== undefined ? `setup:${selectedSetupStep}` : undefined;
    if (selection !== undefined && selection !== lastRailSelectionRef.current) setNarrowPane("detail");
    lastRailSelectionRef.current = selection;
  }, [selectedProblemKey, selectedReceiptId, selectedSetupStep]);

  const showNarrowQueue = useCallback(() => {
    // Leaving a receipt, problem, or setup step lets choosing it again reopen it.
    setSelectedReceiptId(undefined);
    setSelectedProblemKey(undefined);
    setSelectedSetupStep(undefined);
    setNarrowPane("list");
  }, []);

  const stepQueue = useCallback((delta: 1 | -1) => {
    const order = visibleRailOrder;
    if (order.length === 0) return;
    const currentIndex = activeQueueItem ? order.findIndex((item) => item.id === activeQueueItem.id) : -1;
    const nextIndex = currentIndex === -1
      ? 0
      : Math.max(0, Math.min(order.length - 1, currentIndex + delta));
    const nextItem = order[nextIndex];
    if (!nextItem) return;
    if (activeQueueItem && activeQueueItem.id !== nextItem.id) {
      clearArmed(activeQueueItem.id);
    }
    setAcceptedActionReceipt(undefined);
    setSelectedQueueId(nextItem.id);
    setFeedbackOpen(false);
    const rowEl = rowRefs.current[nextItem.id];
    if (rowEl) {
      rowEl.focus({ preventScroll: true });
      rowEl.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeQueueItem, clearArmed, visibleRailOrder]);

  // The narrow detail steps through the Queue without the hidden rail taking focus.
  const stepNarrowDetail = useCallback((delta: 1 | -1) => {
    const order = visibleRailOrder;
    const currentIndex = activeQueueItem ? order.findIndex((item) => item.id === activeQueueItem.id) : -1;
    const nextItem = order[Math.max(0, Math.min(order.length - 1, currentIndex + delta))];
    if (nextItem && nextItem.id !== activeQueueItem?.id) handleSelectQueueItem(nextItem.id, true);
  }, [activeQueueItem, handleSelectQueueItem, visibleRailOrder]);

  // With nothing selected the detail is only a placeholder, so the Queue
  // (and its first-use and setup rows) keeps the narrow column.
  const narrowHasDetail = Boolean(
    activeSelectedReceipt
    || activeSelectedProblem
    || activeSetupStepPane
    || activeQueueItem
    || (receiptHoldsQueueDrawer && acceptedActionReceipt),
  );
  const effectiveNarrowPane = !narrowHasDetail
    ? "list"
    : narrowPane ?? (queueIsEmpty && activeSetupStepPane !== undefined ? "detail" : "list");

  // At ≤760px the Queue and the detail take turns in one column, and the
  // hidden side is display:none, so it cannot keep focus. Opening a detail
  // from the Queue focuses the detail; going back returns focus to the Queue
  // control that opened it, or to the selected row.
  const splitRef = useRef<HTMLDivElement>(null);
  const detailPaneRef = useRef<HTMLElement>(null);
  const railFocusRef = useRef<HTMLElement | null>(null);
  const shownNarrowPane = narrow && homeView === "queue" ? effectiveNarrowPane : undefined;
  const prevShownNarrowPaneRef = useRef(shownNarrowPane);
  useLayoutEffect(() => {
    const previous = prevShownNarrowPaneRef.current;
    prevShownNarrowPaneRef.current = shownNarrowPane;
    const split = splitRef.current;
    // A sheet may have just removed its focused control (for example,
    // Mark live). A resize must not pull focus into the Queue behind it.
    if (props.overlay || !split || shownNarrowPane === undefined || previous === shownNarrowPane) return;
    const rail = split.querySelector<HTMLElement>("[data-testid='factory-queue-rail']");
    const active = document.activeElement;
    const focusLost = !active || active === document.body;
    if (shownNarrowPane === "detail") {
      if (!focusLost && !(rail && rail.contains(active))) return;
      (detailPaneRef.current ?? titleRef.current)?.focus({ preventScroll: true });
      return;
    }
    if (!focusLost && !(split.contains(active) && !(rail && rail.contains(active)))) return;
    const origin = railFocusRef.current;
    const selectedRow = activeQueueItem ? rowRefs.current[activeQueueItem.id] : undefined;
    // A Queue row that opened the detail is only the way back while it is
    // still the selection; after stepping in the detail, focus the row the
    // operator stepped to.
    const originIsOtherRow = Boolean(origin?.closest("[data-testid='factory-queue-row']")) && origin !== selectedRow;
    const target = origin?.isConnected && rail?.contains(origin) && !(originIsOtherRow && selectedRow)
      ? origin
      : selectedRow;
    target?.focus({ preventScroll: true });
  }, [activeQueueItem, props.overlay, shownNarrowPane]);

  const handleSelectScope = useCallback((nextScope: "all" | string) => {
    const picked = props.pickerProjects.find((p) => p.key === nextScope);
    if (picked?.requiresRegistration && !picked.tracked) {
      props.adding?.addPath(picked.path, picked.tracked === false && (picked.origin || picked.isGitRepository) ? picked.key : undefined);
      return;
    }
    const nextFilter: FactoryScopeFilter | undefined = nextScope === "all"
      ? undefined
      : { include: [nextScope], exclude: [] };
    setScopeFilter(nextFilter);
    writeFactoryViewPreferences({ scope: nextScope, scopeFilter: nextFilter });
    if (nextScope !== "all") {
      setRecentProjectKeys(recordRecentFactoryProjectKey(nextScope));
    }
    setPinnedRailOrder(undefined);
    setRuntimeById({});
    setAcceptedActionReceipt(undefined);
    setSelectedQueueId(undefined);
    setBoardSelectedRowKey(undefined);
    setFeedbackOpen(false);
    const targets = nextScope === "all"
      ? props.projects
      : props.projects.filter((p) => p.key === nextScope);
    if (online && targets.length > 0) {
      void fleet.readProjects(targets);
    }
  }, [fleet, online, props.adding, props.pickerProjects, props.projects]);

  const applyScopeFilter = useCallback((nextFilter: FactoryScopeFilter | undefined) => {
    const next = factoryScopeView(nextFilter, projectKeys);
    setScopeFilter(nextFilter);
    writeFactoryViewPreferences({ scope: next.scope, scopeFilter: nextFilter });
    setPinnedRailOrder(undefined);
    if (!online) return;
    // Read only the projects this change brings into view.
    const wasVisible = (key: string) => activeSelectedKeys === null || activeSelectedKeys.has(key);
    const targets = props.projects.filter((p) => (
      (next.visibleKeys === null || next.visibleKeys.has(p.key)) && !wasVisible(p.key)
    ));
    if (targets.length > 0) void fleet.readProjects(targets);
  }, [activeSelectedKeys, fleet, online, projectKeys, props.projects]);

  const handleCycleScopeProject = useCallback((projectKey: string) => {
    applyScopeFilter(cycleFactoryScopeFilter(scopeFilter, projectKey));
  }, [applyScopeFilter, scopeFilter]);

  const handleTrackSidebarProject = useCallback((project: FactoryProjectOption) => {
    if (trackingProjectKey || ownership.holder) return;
    if (!project.remoteOnly && ((project.requiresRegistration && project.tracked !== false) || !props.autopilot)) {
      props.adding?.addPath(project.path);
      return;
    }
    if (!props.autopilot) return;
    setTrackingProjectKey(project.key);
    void props.autopilot({
      action: "set_project_tracking",
      projectKey: project.key,
      tracked: true,
    }).then(
      () => {
        props.onMarkProjectTracked(project.key);
        // A newly tracked project joins an "only these" selection.
        setScopeFilter((prev) => (
          prev ? revealFactoryScopeProject(prev, project.key, [...projectKeys, project.key]) : prev
        ));
        const trackedProject: FactoryProjectOption = { ...project, tracked: true, requiresRegistration: undefined };
        if (online) void fleet.readProjects([trackedProject]);
        props.onRefreshProjects();
        showToast(`Tracked ${project.label}`);
      },
      (cause) => {
        setAutopilotError(cause instanceof Error ? cause.message : `Could not track ${project.label}.`);
        void ownership.refresh();
      },
    ).finally(() => {
      setTrackingProjectKey(undefined);
    });
  }, [fleet, online, ownership.holder, ownership.refresh, projectKeys, props, showToast, trackingProjectKey]);

  const handleUntrackSidebarProject = useCallback((project: FactoryProjectOption) => {
    if (trackingProjectKey || !props.autopilot) return;
    setTrackingProjectKey(project.key);
    setAutopilotError(undefined);
    void props.autopilot({
      action: "set_project_tracking",
      projectKey: project.key,
      tracked: false,
    }).then(
      () => {
        delete syncedInventoryRef.current[project.key];
        props.onMarkProjectUntracked(project.key);
        setScopeFilter((prev) => {
          if (!prev) return prev;
          const nextInclude = prev.include.filter((key) => key !== project.key);
          const nextExclude = prev.exclude.filter((key) => key !== project.key);
          const nextFilter = nextInclude.length > 0 || nextExclude.length > 0
            ? { include: nextInclude, exclude: nextExclude }
            : undefined;
          const remainingKeys = projectKeys.filter((key) => key !== project.key);
          const nextScope = factoryScopeView(nextFilter, remainingKeys).scope;
          writeFactoryViewPreferences({ scope: nextScope, scopeFilter: nextFilter });
          return nextFilter;
        });
        props.onRefreshProjects();
        showToast(`Stopped tracking ${project.label} in this profile. Other machines can still run automation.`);
      },
      (cause) => {
        setAutopilotError(cause instanceof Error ? cause.message : `Could not stop tracking ${project.label}.`);
      },
    ).finally(() => {
      setTrackingProjectKey(undefined);
    });
  }, [projectKeys, props, showToast, trackingProjectKey]);

  const handleUpdateLocalPolicy = useCallback(async (projectKey: string, patch: FactoryLocalProjectPolicy): Promise<boolean> => {
    if (!props.autopilot || autopilotBusy) return false;
    setAutopilotSavedLabel(undefined);
    setAutopilotBusy(true);
    setAutopilotError(undefined);
    try {
      const result = await props.autopilot({
        action: "update_local_policy",
        projectKey,
        patch,
      }) as FactoryAutopilotProjectSnapshot | undefined;
      if (patch.autopilotMode && (result?.projectKey !== projectKey
        || (result.localMode === undefined ? result.policy.autopilot.mode : result.localMode) !== patch.autopilotMode)) {
        throw new Error("Could not confirm the saved mode. Refresh Autopilot to check this profile.");
      }
      if (result?.projectKey === projectKey) {
        storeAutopilotSnapshot(projectKey, result);
        if (patch.autopilotMode) setLocalRefreshNonce((value) => value + 1);
      }
      // The owner filters the queue by the import policy; read it again so the
      // queue and the remote list move together (the forge cache answers it).
      const changedProject = patch.prImport !== undefined ? projectByKey.get(projectKey) : undefined;
      if (changedProject && online) void fleet.readProjects([changedProject]);
      const label = projectByKey.get(projectKey)?.label ?? "profile";
      setAutopilotSavedLabel(`✓ Saved to profile · ${label}${patch.autopilotMode ? ` · ${modeLabels[patch.autopilotMode]}` : ""}`);
      return true;
    } catch (cause) {
      setAutopilotError(cause instanceof Error ? cause.message : "Could not save project policy.");
      return false;
    } finally {
      setAutopilotBusy(false);
    }
  }, [autopilotBusy, fleet, online, projectByKey, props.autopilot, storeAutopilotSnapshot]);

  const remotePrProjects = useMemo<FactoryRemotePrProject[]>(() => scopedProjects.flatMap((project) => {
    const inventory = fleet.entriesByProject.get(project.key)?.inventory;
    const repository = inventory
      ? `${inventory.repository.owner}/${inventory.repository.name}`
      : project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined;
    if (!repository) return [];
    return [{
      key: project.key,
      label: project.label,
      repository,
      ...(inventory?.repository.id ? { repositoryId: inventory.repository.id } : {}),
      remote: inventory?.remotePullRequests ?? [],
      prImport: autopilotSnapshots[project.key]?.prImport ?? inventory?.prImport ?? "linked",
    }];
  }), [autopilotSnapshots, fleet.entriesByProject, scopedProjects]);

  const handleImportRemotePrs = useCallback(async (
    projectKey: string,
    rows: readonly (FactoryRemotePullRequest | FactoryRemotePrSearchRow)[],
    repositoryId?: string,
  ) => {
    const autopilot = props.autopilot;
    const project = projectByKey.get(projectKey);
    const target = remotePrProjects.find((entry) => entry.key === projectKey);
    if (!autopilot || !project || !target) throw new Error("Importing needs this profile's Factory owner.");
    const id = repositoryId ?? target.repositoryId;
    if (!id) throw new Error("Refresh the project before importing.");
    const importedNumbers: number[] = [];
    let firstError: unknown;
    try {
      for (const row of rows) {
        try {
          await autopilot({
            action: "attach_pr",
            projectKey,
            repository: target.repository,
            repositoryId: id,
            prNumber: row.number,
            title: row.title,
            url: row.url,
            draft: row.draft,
            lifecycle: "open",
            imported: true,
          });
          importedNumbers.push(row.number);
        } catch (cause) {
          firstError = cause;
          break;
        }
      }
    } finally {
      if (importedNumbers.length > 0) {
        setAutopilotRefreshNonce((n) => n + 1);
        if (online) void fleet.readProjects([project], { refresh: true });
      }
    }
    if (firstError !== undefined) {
      const message = firstError instanceof Error ? firstError.message : "Could not import that pull request.";
      if (importedNumbers.length > 0) {
        showToast(
          importedNumbers.length === 1
            ? `Imported #${importedNumbers[0]!}; stopped on error`
            : `Imported ${importedNumbers.length} pull requests; stopped on error`,
        );
        return { importedNumbers, error: `Imported ${importedNumbers.length} of ${rows.length}: ${message}` };
      }
      throw firstError;
    }
    showToast(rows.length === 1 ? `Imported #${rows[0]!.number}` : `Imported ${rows.length} pull requests`);
    return { importedNumbers };
  }, [fleet, online, projectByKey, props.autopilot, remotePrProjects, showToast]);

  const searchRemotePrs = useMemo(() => {
    const search = api?.searchFactoryRemotePullRequests;
    return search
      ? (request: FactoryRemotePrSearchRequest): Promise<FactoryRemotePrSearchResult> => search(request)
      : undefined;
  }, [api]);

  const handleSetPrImport = useCallback(async (projectKey: string, prImport: FactoryPrImportPolicy) => {
    await handleUpdateLocalPolicy(projectKey, { prImport });
  }, [handleUpdateLocalPolicy]);

  const handleCloseBotPr = useCallback((item: FactoryQueueItem) => {
    const pr = item.row.pr;
    if (!pr || closingPrId) return;
    if (!props.autopilot) {
      if (pr.url) openExternalUrl(pr.url);
      return;
    }
    setClosingPrId(item.id);
    setAutopilotError(undefined);
    void props.autopilot({
      action: "close_pr_and_settle",
      projectKey: item.projectKey,
      runId: item.row.run?.id,
      prNumber: pr.number,
      prUrl: pr.url,
      settleThread: false,
    }).then(
      () => {
        patchRuntime(item.id, {
          phase: "sent",
          tombLabel: "PR closed",
          liveLabel: `Closed #${pr.number} on GitHub`,
        });
        showToast(`Closed #${pr.number}`);
        scheduleAutoAdvance(item.id);
      },
      (cause) => {
        setAutopilotError(cause instanceof Error ? cause.message : `Could not close #${pr.number}.`);
      },
    ).finally(() => {
      setClosingPrId(undefined);
    });
  }, [closingPrId, patchRuntime, props.autopilot, scheduleAutoAdvance, showToast]);

  const handleSelectHomeView = useCallback((nextView: FactoryHomeView) => {
    if (nextView === "dreaming") setVisitedDreaming(true);
    else setDreamingCard(undefined);
    if (nextView !== "queue") setShowQuiet(false);
    // Choosing Queue, even from inside a narrow decision, shows the Queue.
    else setNarrowPane("list");
    homeViewRef.current = nextView;
    setHomeView(nextView);
    writeFactoryViewPreferences({ homeView: nextView });
    setPinnedRailOrder(undefined);
    // Clear tombstones on view switch per HANDOFF.md §2.1.
    setRuntimeById((prev) => {
      const cleaned: Record<string, FactoryQueueRuntimeEntry | undefined> = {};
      for (const [id, entry] of Object.entries(prev)) {
        if (entry && !isTombstonePhase(entry.phase)) cleaned[id] = entry;
      }
      return cleaned;
    });
  }, []);

  // I5: coming back from a Connect → Settings detour restores the project,
  // view and setup step Factory held when Connect was pressed. Main hands the
  // place over once, after the Settings bar's Back to Factory: a reopened
  // window takes it on mount, a raised one when main says it is ready.
  const takeSettingsRestore = api?.takeFactorySettingsRestore;
  const onSettingsRestoreReady = api?.onFactorySettingsRestoreReady;
  const reopenSetup = guided.reopenSetup;
  const projectsRef = useRef(props.projects);
  projectsRef.current = props.projects;
  // An overlay opened during the Settings detour would cover the restored
  // place, so the restore closes it through the guarded close path.
  const restoreOverlayRef = useRef({ overlay: props.overlay, closeOverlay: props.closeOverlay });
  restoreOverlayRef.current = { overlay: props.overlay, closeOverlay: props.closeOverlay };
  const handledDreamingLink = useRef(0);
  useEffect(() => {
    if (props.dreamingLink <= handledDreamingLink.current || props.overlay) return;
    handledDreamingLink.current = props.dreamingLink;
    handleSelectHomeView("dreaming");
  }, [handleSelectHomeView, props.dreamingLink, props.overlay]);

  const applySettingsRestoreRef = useRef((_place: FactoryReturnState) => {});
  applySettingsRestoreRef.current = (place) => {
    if (restoreOverlayRef.current.overlay !== null) restoreOverlayRef.current.closeOverlay();
    if (projectsRef.current.some((project) => project.key === place.projectKey)) {
      const scope = { include: [place.projectKey], exclude: [] };
      setScopeFilter(scope);
      writeFactoryViewPreferences({ scope: place.projectKey, scopeFilter: scope });
    }
    handleSelectHomeView(place.view);
    if (place.step) {
      reopenSetup(place.projectKey);
      setSelectedSetupStep(place.step);
    }
  };
  // Main hands a place over only once, so a taken place is applied whenever
  // the window is still mounted when it arrives, even if the effect that sent
  // the take has since re-run (a StrictMode remount, a new handler identity).
  const settingsRestoreMountedRef = useRef(false);
  useEffect(() => {
    if (!takeSettingsRestore) return;
    settingsRestoreMountedRef.current = true;
    const restore = () => {
      void takeSettingsRestore().then((place) => {
        if (place && settingsRestoreMountedRef.current) applySettingsRestoreRef.current(place);
      }).catch(() => undefined);
    };
    restore();
    const unsubscribe = onSettingsRestoreReady?.(restore);
    window.addEventListener("focus", restore);
    return () => {
      settingsRestoreMountedRef.current = false;
      unsubscribe?.();
      window.removeEventListener("focus", restore);
    };
  }, [onSettingsRestoreReady, takeSettingsRestore]);

  // I5: Connect opens the tracker's Settings section in the main window and
  // hands main the place to come back to.
  const openTrackerSettings = api?.openFactorySettings;
  const handleConnectTracker = useCallback((
    tracker: FactoryConnectTracker,
    place: { projectKey: string; projectLabel?: string; step?: FactorySetupStepId },
  ) => {
    if (!openTrackerSettings) {
      showToast("Settings are unavailable in this window.");
      return;
    }
    const returnState: FactoryReturnState = { projectKey: place.projectKey, view: homeViewRef.current === "dreaming" ? "backlog" : homeViewRef.current };
    if (place.step) returnState.step = place.step;
    if (place.projectLabel) returnState.projectLabel = place.projectLabel;
    void openTrackerSettings({ tracker, returnState }).catch(() => showToast("Couldn't open Settings."));
  }, [openTrackerSettings, showToast]);

  const handleSelectBoardViewMode = useCallback((nextMode: FactoryViewMode) => {
    setBoardViewMode(nextMode);
    writeFactoryViewPreferences({ viewMode: nextMode });
  }, []);

  const handleRefresh = useCallback(() => {
    requestedPrDetailsRef.current.clear();
    syncedInventoryRef.current = {};
    setPinnedRailOrder(undefined);
    setRuntimeById({});
    setAutopilotRefreshNonce((n) => n + 1);
    setWorkflowLibraryRefreshNonce((n) => n + 1);
    setLocalRefreshNonce((n) => n + 1);
    federationTodos.sharedTodos.refresh();
    if (coverageTimerRef.current !== undefined) {
      clearTimeout(coverageTimerRef.current);
      coverageTimerRef.current = undefined;
    }
    if (online && scopedProjects.length > 0) {
      const startedGen = coverageGenRef.current;
      void fleet.readProjects(scopedProjects, { refresh: true }).then((ok) => {
        if (ok) {
          lastCoverageCoveredGenRef.current = Math.max(lastCoverageCoveredGenRef.current, startedGen);
          if (coverageGenRef.current === startedGen) {
            dirtyCoverageKeysRef.current.clear();
          }
        } else {
          flushDirtyCoverage();
        }
      });
    }
  }, [federationTodos.sharedTodos, fleet, flushDirtyCoverage, online, scopedProjects]);

  const runAutopilotAction = useCallback(async (cmd: FactoryAutopilotCommand, projectKey: string) => {
    if (!props.autopilot) return;
    setAutopilotBusy(true);
    setAutopilotError(undefined);
    try {
      const response = await props.autopilot(cmd) as Partial<FactoryAutopilotProjectSnapshot> | undefined;
      if (response && typeof response.projectKey === "string" && Array.isArray(response.runs)) {
        storeAutopilotSnapshot(projectKey, response as FactoryAutopilotProjectSnapshot);
      } else {
        const proj = projectByKey.get(projectKey);
        const snap = await props.autopilot({
          action: "snapshot",
          projectKey,
          repository: proj?.origin ? `${proj.origin.owner}/${proj.origin.repository}` : undefined,
        }) as FactoryAutopilotProjectSnapshot;
        storeAutopilotSnapshot(projectKey, snap);
      }
    } catch (cause) {
      setAutopilotError(cause instanceof Error ? cause.message : "Could not update Autopilot run.");
    } finally {
      setAutopilotBusy(false);
    }
  }, [projectByKey, props.autopilot, storeAutopilotSnapshot]);

  const prevBoardSelectedKeyRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const prevKey = prevBoardSelectedKeyRef.current;
    prevBoardSelectedKeyRef.current = boardSelectedRowKey;
    if (boardSelectedRowKey) {
      titleRef.current?.focus({ preventScroll: true });
    } else if (prevKey && homeView === "board") {
      const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(prevKey)
        : prevKey.replace(/["\\]/g, "\\$&");
      const target = queueRef.current?.querySelector<HTMLElement>(`[data-row-key="${escaped}"]`);
      (target ?? queueRef.current)?.focus();
    }
  }, [boardSelectedRowKey, homeView]);

  const closeBoardDrawer = useCallback(() => {
    boardSelectedPrRef.current = undefined;
    setAcceptedActionReceipt(undefined);
    setBoardSelectedRowKey(undefined);
    setFeedbackOpen(false);
  }, []);

  const openBoardDrawer = useCallback((rowKey: string) => {
    setAcceptedActionReceipt(undefined);
    setBoardSelectedRowKey(rowKey);
    setFeedbackOpen(false);
  }, []);

  const openBriefForProject = useCallback((projectKey?: string, initialText?: string) => {
    setBriefProjectKey(projectKey ?? primaryProject?.key);
    if (initialText !== undefined) {
      setBriefDraft((prev) => ({ text: initialText, nonce: (prev?.nonce ?? 0) + 1 }));
    }
    props.setOverlay("brief");
  }, [primaryProject?.key, props]);

  const handlePromoteBacklogToBrief = useCallback((card: ThreadTodo) => {
    const cardProject = card.targetProject ?? card.sourceProject;
    openBriefForProject(cardProject?.key, formatBacklogBriefDraft(card));
  }, [openBriefForProject]);

  // Trigger merge via keyboard `m m` or click.
  const triggerKeyboardMerge = useCallback(() => {
    const item = activeDrawerItem;
    if (!item?.row.pr || !item.headOid || !props.mergePr) return;
    const rt = effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow);
    if (rt?.phase === "merging" || isTombstonePhase(rt?.phase)) return;
    const mergeable = item.canDirectMerge && (!item.requiresAck || Boolean(rt?.ack));
    if (!mergeable) {
      if (item.canDirectMerge && item.requiresAck && !rt?.ack) {
        showToast("Tick the acknowledgement checkbox before merging.");
      }
      return;
    }
    if (rt?.phase === "armed") {
      clearArmed(item.id);
      const primaryBtn = drawerRef.current?.querySelector<HTMLButtonElement>('[data-testid="factory-decision-primary"]');
      primaryBtn?.click();
      return;
    }
    patchRuntime(item.id, { phase: "armed" });
    if (armedTimerRef.current !== undefined) window.clearTimeout(armedTimerRef.current);
    armedTimerRef.current = window.setTimeout(() => {
      armedTimerRef.current = undefined;
      clearArmed(item.id);
    }, 4000);
  }, [activeDrawerItem, clearArmed, mergedRuntimeById, patchRuntime, props.mergePr, showToast, snoozeClockNow]);

  // Keyboard-first triage (`HANDOFF.md §7`).
  useFactoryKeyboard({
    enabled: true,
    overlayOpen: props.overlay !== null || revertModalTarget !== null,
    scopeOpen,
    homeView,
    canMergeAll: openReadyItems.length >= 2 && Boolean(props.mergePr),
    isArmedMerge: Boolean(
      activeDrawerItem && effectiveQueueRuntimeEntry(activeDrawerItem, mergedRuntimeById[activeDrawerItem.id], snoozeClockNow)?.phase === "armed",
    ),
    boardDrawerOpen: Boolean(homeView === "board" && (activeBoardItem || receiptHoldsBoardDrawer)),
    onStep: stepQueue,
    onSetHomeView: handleSelectHomeView,
    onToggleBoardSubView: () => handleSelectBoardViewMode(boardViewMode === "kanban" ? "timeline" : "kanban"),
    onToggleScope: () => setScopeOpen((open) => !open),
    onMergeKey: triggerKeyboardMerge,
    onMergeAll: () => props.setOverlay("mergeAll"),
    onReviewKey: () => {
      if (!activeDrawerItem || activeDrawerItem.reasonKind !== "needs_review" || activeDrawerItem.row.pr?.draft) return;
      drawerRef.current?.querySelector<HTMLButtonElement>('[data-testid="factory-decision-primary"]')?.click();
    },
    onFixOrFeedbackKey: () => {
      if (!activeDrawerItem) return;
      if (activeDrawerItem.reasonKind === "blocked") {
        drawerRef.current?.querySelector<HTMLButtonElement>('[data-testid="factory-decision-primary"]')?.click();
      } else {
        setFeedbackOpen(true);
      }
    },
    onPrimaryEnter: () => {
      if (!activeDrawerItem) return;
      // Never auto-merge on bare Enter (only armed merge).
      if (!enterRunsFactoryPrimary(activeDrawerItem)) return;
      drawerRef.current?.querySelector<HTMLButtonElement>('[data-testid="factory-decision-primary"]')?.click();
    },
    onSnooze: () => {
      if (!activeDrawerItem?.row.pr) return;
      snoozeItem(activeDrawerItem);
    },
    onOpenThread: () => {
      const ref = activeDrawerItem?.localItem?.threadRef
        ?? activeDrawerItem?.row.linkedThread?.threadRef
        ?? activeDrawerItem?.row.pr?.localState?.threads[0]?.threadRef;
      if (ref) void props.openThread(ref);
    },
    onOpenGithub: () => {
      const url = activeDrawerItem?.row.pr?.url;
      if (url) openExternalUrl(url);
    },
    onCopyLink: () => {
      const url = activeDrawerItem?.row.pr?.url;
      if (!url) return;
      void navigator.clipboard?.writeText(url).catch(() => undefined);
      showToast("PR link copied");
    },
    onNewBrief: () => openBriefForProject(),
    onOpenShortcuts: () => props.setOverlay("keys"),
    onDisarmMerge: () => clearArmed(activeDrawerItem?.id),
    onCloseBoardDrawer: closeBoardDrawer,
  });

  // Dismiss Board drawer on Escape via useDismissableLayer when open.
  const boardDrawerOpen = homeView === "board" && Boolean(activeBoardItem || receiptHoldsBoardDrawer) && props.overlay === null;
  useDismissableLayer({
    open: boardDrawerOpen,
    onDismiss: closeBoardDrawer,
    surfaceRef: drawerRef,
  });

  // Operator focus + Director Voice command runner wiring.
  const currentVoiceMode = props.overlay === "policy" || props.overlay === "brief" || props.overlay === "prepare"
    ? props.overlay : homeView === "dreaming" ? "backlog" : homeView;
  const currentRepoSlug = singleProject?.origin
    ? `${singleProject.origin.owner}/${singleProject.origin.repository}`
    : primaryProjectOriginRepo;
  const voiceQueueSummary = useMemo<OperatorFocusFactoryQueueSummary>(() => {
    let readyCount = 0;
    let cantUndoCount = 0;
    let blockedCount = 0;
    let needsReviewCount = 0;
    const seenReady = new Set<number>();
    const seenNeeds = new Set<number>();
    const readyPrNumbers: number[] = [];
    const needsYouPrNumbers: number[] = [];
    for (const item of partition.ready) {
      if (isTombstonePhase(effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow)?.phase)) {
        continue;
      }
      readyCount += 1;
      const num = item.row.pr?.number ?? item.row.run?.prNumber;
      if (num !== undefined && Number.isSafeInteger(num) && num > 0 && !seenReady.has(num)) {
        seenReady.add(num);
        readyPrNumbers.push(num);
      }
    }
    for (const item of partition.needs) {
      if (isTombstonePhase(effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow)?.phase)) {
        continue;
      }
      if (item.reasonKind === "cant_undo") cantUndoCount += 1;
      else if (item.reasonKind === "blocked") blockedCount += 1;
      else needsReviewCount += 1;
      const num = item.row.pr?.number ?? item.row.run?.prNumber;
      if (num !== undefined && Number.isSafeInteger(num) && num > 0 && !seenNeeds.has(num)) {
        seenNeeds.add(num);
        needsYouPrNumbers.push(num);
      }
    }
    return {
      readyCount,
      cantUndoCount,
      blockedCount,
      needsReviewCount,
      backgroundCount: partition.background.length,
      ...(readyPrNumbers.length > 0 ? { readyPrNumbers } : {}),
      ...(needsYouPrNumbers.length > 0 ? { needsYouPrNumbers } : {}),
    };
  }, [mergedRuntimeById, partition.background.length, partition.needs, partition.ready, snoozeClockNow]);
  const voiceQueueRows = useMemo(() => selectableRail.map((item) => item.row), [selectableRail]);
  const focusSnapshot = useMemo(
    () => homeView === "dreaming" && !props.overlay ? { view: "factory" as const } : buildFactoryFocusSnapshot({
      projectKey: singleProject?.key ?? primaryProjectKey,
      repository: currentRepoSlug,
      mode: currentVoiceMode,
      focusedRow: activeDrawerItem?.row,
      focusedRowOwner: activeDrawerItem,
      queueRows: voiceQueueRows,
      queueSummary: voiceQueueSummary,
    }),
    [activeDrawerItem, homeView, props.overlay, currentRepoSlug, currentVoiceMode, primaryProjectKey, singleProject?.key, voiceQueueRows, voiceQueueSummary],
  );
  useEffect(() => {
    props.onFactoryFocusChange(focusSnapshot);
  }, [focusSnapshot, props.onFactoryFocusChange]);

  const committedFocus = useRef(focusSnapshot);
  useLayoutEffect(() => { committedFocus.current = focusSnapshot; }, [focusSnapshot]);

  const uiCommandContextRef = useRef<FactoryUiCommandContext>({} as FactoryUiCommandContext);
  uiCommandContextRef.current = {
    projectOptions: props.projects,
    ownerForRow: (row) => itemByRowKey.get(row.key),
    findProjectPr: (projectKey, number) => allQueueItems.find((item) =>
      item.projectKey === projectKey && (item.row.pr?.number ?? item.row.run?.prNumber) === number)?.row,
    projectKey: singleProject?.key,
    currentMode: currentVoiceMode,
    rows: scopedRows,
    queueRows: voiceQueueRows,
    focusedRow: activeDrawerItem?.row,
    navigate: ({ project, mode, row }) => {
      flushSync(() => {
        if (project) handleSelectScope(project.key);
        if (mode === "policy") {
          if (props.overlay !== "policy" || project) props.openPolicyOverlay(project?.key);
        } else if (mode === "brief") openBriefForProject(project?.key);
        else if (mode === "prepare") props.setOverlay("prepare");
        else if (mode) {
          if (props.overlay) props.closeOverlay();
          if (homeViewRef.current !== mode) handleSelectHomeView(mode);
        }
        if (row) {
          const item = itemByRowKey.get(row.key);
          if (homeViewRef.current === "queue" && item) setSelectedQueueId(item.id);
          else setBoardSelectedRowKey(row.key);
        }
      });
      return committedFocus.current;
    },
    publishOperatorFocus: api?.publishOperatorFocus,
  };
  useEffect(() => {
    // Registration can drain commands during a React effect. Commit each navigation
    // after that effect so its receipt sees the drawer the operator can see.
    props.onRegisterCommandRunner(async (command) => {
      await Promise.resolve();
      return runFactoryUiCommand(command, uiCommandContextRef.current);
    });
    return () => props.onRegisterCommandRunner(null);
  }, [props.onRegisterCommandRunner]);

  const canStart = Boolean(api?.getNavigationLaunchpadConfig && api.materializeDirectoryLaunchpad);
  const unstartedPrepareItems = useMemo(
    () => (props.submit ? boardPreparationItems(scopedRows, canStart, singleProject?.key ?? primaryProjectKey) : []),
    [canStart, primaryProjectKey, props.submit, scopedRows, singleProject?.key],
  );
  const actionablePrepareCount = useMemo(
    () => unstartedPrepareItems.filter((item) => !item.reason && !item.defaultSkipReason && !item.targetRunning && !item.gates.readyToLand).length,
    [unstartedPrepareItems],
  );

  const oldestObservedAt = useMemo(
    () => fleet.oldestObservedAtFor(scopedProjects.map((p) => p.key)),
    [fleet, scopedProjects],
  );

  const scopedFailedProjects = useMemo(
    () => failedProjects.filter((f) => (
      activeSelectedKeys
        ? activeSelectedKeys.has(f.projectKey)
        : (activeScope === "all" || f.projectKey === activeScope)
    )),
    [activeScope, activeSelectedKeys, failedProjects],
  );
  const hasPrePrReadError = Boolean(prePrReadState.error);
  const hasRefreshFailure = hasPrePrReadError || scopedFailedProjects.length > 0 || Boolean(fleet.error);
  const refreshFailureText = hasPrePrReadError
    ? (prePrReadState.lastSuccessAt !== undefined
      ? `Pre-PR stale · ${formatRelativeTime(prePrReadState.lastSuccessAt)}`
      : "Pre-PR refresh failed")
    : "Partial refresh";

  const scopeRemoteOnlyInfo = useMemo(() => {
    const isRemoteOnly = scopedProjects.length > 0 && scopedProjects.every((project) => Boolean(project.remoteOnly));
    if (!isRemoteOnly) return { isRemoteOnly: false, remoteOnlyHostLabel: undefined };
    const hosts = new Set<string>();
    for (const project of scopedProjects) {
      for (const peer of project.peers ?? []) {
        const label = peer.instanceLabel?.trim();
        if (label) hosts.add(label);
      }
    }
    return {
      isRemoteOnly: true,
      remoteOnlyHostLabel: hosts.size === 1 ? [...hosts][0] : undefined,
    };
  }, [scopedProjects]);

  const renderDrawer = (item: FactoryQueueItem, closable: boolean) => {
    if (item.localItem) {
      const localItem = item.localItem;
      const itemAutopilotMode = autopilotSnapshots[item.projectKey]?.policy.autopilot.mode;
      const itemAutopilotOff = Boolean(props.autopilot) && (!itemAutopilotMode || itemAutopilotMode === "off");
      return (
        <FactoryLocalDrawer
          key={item.id}
          item={localItem}
          budgetContext={budgetHoldContext(item.projectKey)}
          showRepo={hasMultipleVisibleRepos}
          closable={closable}
          autopilotOff={itemAutopilotOff}
          snippets={workflowLibrary?.snippets ?? []}
          skills={skillsByProject[item.projectKey] ?? []}
          busy={localStepBusy}
          canApprove={!prePrReadState.loading && !hasPrePrReadError}
          error={localStepError}
          drawerRef={drawerRef}
          titleRef={titleRef}
          onClose={closeBoardDrawer}
          onOpenThread={(ref) => void props.openThread(ref)}
          onForgeSettings={api?.openFactorySettings ? () => void api.openFactorySettings?.({ destination: "forge-tools" })
            .catch(() => showToast("Could not open Agent forge tools.")) : undefined}
          onHandback={api?.factoryPublicationHandback}
          onRefreshAfterHandback={() => setLocalRefreshNonce((n) => n + 1)}
          onEditWorkflow={() => {
            if (!isPublicationWorkflow(localItem)) props.openPolicyOverlay(item.projectKey);
            else if (localItem.peer) showToast("Configure PR Late on " + localItem.peer.instanceLabel);
            else if (api?.factoryProjectSetup) openLaunchSetup(item.projectKey);
            else showToast("PR Late setup is unavailable on this machine.");
          }}
          onSetupSemiAuto={props.autopilot ? () => props.openPolicyOverlay(item.projectKey) : undefined}
          onAdvanceStep={(stepParams) => handleAdvanceLocalStep(localItem, stepParams)}
          onRunUxAction={
            api?.runFactoryLaunchUxAction
              ? (uxRequest) => handleRunLaunchUxAction(localItem, uxRequest)
              : undefined
          }
          onControlContinuation={
            api?.controlFactoryThreadContinuation
              ? (continuationParams) => handleControlContinuation(localItem, continuationParams)
              : undefined
          }
        />
      );
    }

    const project = projectByKey.get(item.projectKey);
    const fleetEntry = fleet.entriesByProject.get(item.projectKey);
    const prNumber = item.row.pr?.number;
    const detail = prNumber !== undefined ? fleetEntry?.details.get(prNumber) : undefined;
    const rt = effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow);

    const trackedNumber = item.row.branch && !item.row.pr && item.row.branch.workItem.provider === "github"
      && item.row.branch.workItem.kind === "pull_request"
      ? item.row.branch.workItem.number
      : undefined;

    const itemAutopilotMode = autopilotSnapshots[item.projectKey]?.policy.autopilot.mode;
    const itemAutopilotOff = Boolean(props.autopilot) && (!itemAutopilotMode || itemAutopilotMode === "off");

    const effectiveWorkflow = workflowLibrary
      ? resolveEffectiveProjectWorkflow(
        item.projectKey,
        workflowLibrary,
        autopilotSnapshots[item.projectKey]?.policy.workflow,
      )
      : undefined;
    const postPrSteps = effectiveWorkflow
      ? partitionWorkflowStepsByPhase(effectiveWorkflow.steps).postPr.filter(isStepEnabled)
      : [];
    const ownerThreadRef = item.row.pr?.localState?.threads[0]?.threadRef ?? item.row.linkedThread?.threadRef;
    const postPrWorkflow = effectiveWorkflow && postPrSteps.length > 0 && ownerThreadRef
      ? {
        workflowName: effectiveWorkflow.workflowName,
        steps: postPrSteps,
        onRunStep: async (step: FactoryWorkflowStep) => {
          const parsed = parseThreadUrl(ownerThreadRef);
          if (!parsed) throw new Error("Owning thread target is unavailable.");
          const backend = parsed.backend ?? "codex";
          const federationTarget = parsed.instanceId
            ? { scope: "remote" as const, instanceId: parsed.instanceId }
            : undefined;
          if (step.kind === "review") {
            if (!api?.startReview) throw new Error("Review start is unavailable.");
            await api.startReview({
              threadId: parsed.threadId,
              backend,
              federationTarget,
              target: { type: "baseBranch", branch: item.baseRef },
            });
            showToast(`Started ${step.label} on #${prNumber ?? ""}`);
            return;
          }
          if (!props.submit) throw new Error("Prompt submission is unavailable.");
          let promptText: string;
          let skillWarnings: string[] = [];
          if (step.kind === "rebase") {
            promptText = `Rebase this branch cleanly onto ${item.baseRef}, verify tests/lint still pass, and push the updated branch.`;
          } else {
            const rawText = resolveStepPromptText(step, item.projectKey, workflowLibrary?.snippets ?? []).text;
            if (!rawText.trim()) throw new Error(`Step "${step.label}" has no prompt text.`);
            let projectSkills = skillsByProject[item.projectKey];
            if (projectSkills === undefined && api?.listFactoryProjectSkills) {
              try {
                const catalog = await api.listFactoryProjectSkills({ projectKey: item.projectKey });
                projectSkills = catalog.skills;
                setSkillsByProject((prev) => ({ ...prev, [item.projectKey]: catalog.skills }));
              } catch {
                projectSkills = undefined;
              }
            }
            const resolvedSkills = resolveWorkflowPromptSkills({
              text: rawText,
              harness: backend,
              worktreeRoot: federationTarget ? undefined : project?.path,
              availableSkills: projectSkills,
            });
            promptText = resolvedSkills.text;
            skillWarnings = resolvedSkills.warnings;
          }
          await props.submit({
            threadId: parsed.threadId,
            backend,
            federationTarget,
            input: [{ type: "text", text: promptText }],
          });
          showToast(
            skillWarnings.length > 0
              ? `Sent ${step.label} (${skillWarnings[0]})`
              : `Sent ${step.label} to thread`,
          );
        },
      }
      : undefined;

    return (
      <FactoryDecisionDrawer
        key={item.id}
        row={item.row}
        queueItem={item}
        queueRuntime={rt}
        projectLabel={item.projectLabel}
        showRepo={hasMultipleVisibleRepos}
        closable={closable}
        evidence={detail?.evidence ?? item.evidence}
        expected={detail?.expected}
        change={detail?.change ?? item.change}
        checks={detail?.checks}
        unavailable={detail?.unavailable}
        observedAt={detail?.observedAt ?? fleetEntry?.inventory?.authority.observedAt}
        busy={fleet.pending}
        autopilotBusy={autopilotBusy}
        online={online}
        canCompare={Boolean(fleetEntry?.branch && item.row.pr && !item.row.branch)}
        trackedNumber={trackedNumber}
        drawerRef={drawerRef}
        titleRef={titleRef}
        onClose={closeBoardDrawer}
        openThread={props.openThread}
        projectKey={item.projectKey}
        submitPreparation={props.submit}
        startReview={api?.startReview}
        backendCatalogs={backendCatalogs}
        taskStarter={canStart && api && project ? () => factoryTaskStarter(api, project) : undefined}
        mergePullRequest={props.mergePr}
        markPullRequestReady={props.markReadyPr}
        onClosePr={item.isBot && item.row.pr?.lifecycle === "open" ? () => handleCloseBotPr(item) : undefined}
        closePrBusy={closingPrId === item.id}
        autopilotOff={itemAutopilotOff}
        onSetupSemiAuto={props.autopilot ? () => props.openPolicyOverlay(item.projectKey) : undefined}
        postPrWorkflow={postPrWorkflow}
        feedbackOpen={feedbackOpen}
        onFeedbackOpenChange={setFeedbackOpen}
        onMergeStart={() => patchRuntime(item.id, { phase: "merging", error: undefined, currentHeadOid: undefined })}
        onMergeSuccess={(mergeCommitSha) => {
          patchRuntime(item.id, {
            phase: "merged",
            mergeCommitSha,
            error: undefined,
            currentHeadOid: undefined,
            tombLabel: `Merged into ${item.baseRef}`,
          });
          setLocalRefreshNonce((n) => n + 1);
          scheduleAutoAdvance(item.id);
        }}
        onMergeQueued={(message) => {
          patchRuntime(item.id, {
            phase: "queued",
            error: undefined,
            currentHeadOid: undefined,
            tombLabel: "Queued in merge queue",
            liveLabel: message,
          });
          scheduleAutoAdvance(item.id);
        }}
        onMergeRefused={(message, currentHeadOid) => {
          patchRuntime(item.id, { phase: "failed", error: message, currentHeadOid });
        }}
        onClearFailure={() => {
          setRuntimeById((prev) => {
            const cur = prev[item.id];
            if (cur?.phase !== "failed") return prev;
            const next = { ...cur, phase: "idle" as const };
            delete next.error;
            delete next.currentHeadOid;
            return { ...prev, [item.id]: next };
          });
        }}
        onMarkReadySuccess={() => {
          patchRuntime(item.id, {
            phase: "marked_ready",
            tombLabel: "Marked ready",
            liveLabel: "Ready for review on GitHub · checks and review starting…",
          });
          scheduleAutoAdvance(item.id);
        }}
        onActionSent={(action, liveLabel) => {
          const tombLabel = action === "start_review"
            ? "Review started"
            : action === "rebase"
              ? "Rebase sent"
              : "Fix sent";
          patchRuntime(item.id, { phase: "sent", tombLabel, liveLabel });
          scheduleAutoAdvance(item.id);
        }}
        onSnooze={() => snoozeItem(item)}
        onUnsnooze={() => unsnoozeItem(item)}
        onAckChange={(checked) => patchRuntime(item.id, { ack: checked })}
        onMethodChange={(method) => patchRuntime(item.id, { method })}
        onNextItem={() => stepQueue(1)}
        onRevertBrief={() => {
          setRevertModalTarget({
            item,
            mergeCommitSha: rt?.mergeCommitSha ?? detail?.evidence?.mergeCommitOid ?? item.evidence?.mergeCommitOid,
          });
        }}
        onPauseRun={props.autopilot
          ? (runId) => {
            patchRuntime(item.id, { phase: "paused" });
            void runAutopilotAction({ action: "pause", projectKey: item.projectKey, runId }, item.projectKey);
          }
          : undefined}
        onResumeRun={props.autopilot
          ? (runId) => {
            patchRuntime(item.id, { phase: "idle" });
            void runAutopilotAction({ action: "resume", projectKey: item.projectKey, runId }, item.projectKey);
          }
          : undefined}
        onTakeOverRun={props.autopilot
          ? (runId) => {
            patchRuntime(item.id, { phase: "taken" });
            void runAutopilotAction({ action: "take_over", projectKey: item.projectKey, runId }, item.projectKey);
          }
          : undefined}
        onApproveCommit={props.autopilot
          ? (runId, commitOid) => {
            patchRuntime(item.id, { phase: "approved", tombLabel: "Commit approved" });
            void runAutopilotAction({
              action: "record_human_approval",
              projectKey: item.projectKey,
              runId,
              actor: "operator",
              commitOid,
            }, item.projectKey);
            scheduleAutoAdvance(item.id);
          }
          : undefined}
        onApproveSpec={props.autopilot
          ? (runId) => {
            patchRuntime(item.id, {
              phase: "approved",
              tombLabel: "Spec approved",
              liveLabel: `Implementing on ${item.hostLabel ?? "this machine"}…`,
            });
            void runAutopilotAction({
              action: "spec_approved",
              projectKey: item.projectKey,
              runId,
              actor: "operator",
            }, item.projectKey);
            scheduleAutoAdvance(item.id);
          }
          : undefined}
        onCompare={() => {
          const targetPr = prNumber ?? trackedNumber;
          if (project && targetPr !== undefined) {
            void fleet.readPrDetail({ project, prNumber: targetPr, compare: true });
          }
        }}
        onRefresh={(checks) => {
          const targetPr = prNumber ?? trackedNumber;
          if (project && targetPr !== undefined) {
            void fleet.readPrDetail({
              project,
              prNumber: targetPr,
              checks,
              refresh: checks === undefined,
              compare: prNumber === undefined,
            });
          } else if (project) {
            void fleet.readProjects([project], { refresh: true });
          }
        }}
      />
    );
  };

  const briefProject = projectByKey.get(briefProjectKey ?? "") ?? primaryProject;
  const untrackedSidebarProjects = useMemo(() => {
    if (props.projects.length > 0) return undefined;
    return partitionFactoryScopeProjects(props.pickerProjects).untrackedRepositories.map(({ project }) => ({
      key: project.key,
      label: project.label,
      ...(project.origin ? { slug: `${project.origin.owner}/${project.origin.repository}` } : {}),
    }));
  }, [props.pickerProjects, props.projects.length]);

  const effectiveAutopilotRepoKey = useMemo(() => {
    if (!effectiveAutopilotProject) return undefined;
    if (effectiveAutopilotProject.repositoryKey) {
      return normalizeCanonicalRepositoryKey(effectiveAutopilotProject.repositoryKey);
    }
    if (effectiveAutopilotProject.origin) {
      return canonicalRepositoryKeyFromOrigin(effectiveAutopilotProject.origin);
    }
    return undefined;
  }, [effectiveAutopilotProject]);

  const refreshFederationPolicies = useCallback(async (repoKey: string | undefined) => {
    const readFed = api?.readFactoryFederationPolicies;
    if (!readFed || !repoKey) return;
    const pending = federationReads.current;
    const token = Symbol();
    pending.set(repoKey, token);
    try {
      const response = await readFed({ repositoryKeys: [repoKey] });
      const summary = response?.repositories?.[repoKey];
      if (summary && pending.get(repoKey) === token) {
        setFederationPoliciesByRepo((prev) => ({ ...prev, [repoKey]: summary }));
      }
    } catch {
      // A failed refresh must leave confirmed writes visible.
    } finally {
      if (pending.get(repoKey) === token) pending.delete(repoKey);
    }
  }, [api?.readFactoryFederationPolicies]);

  // Always keep federation/Refinery policy loaded for the active project so Fleet Health,
  // Stuck, Backlog, Guided Setup, and Go-live reflect live peer & Refinery state without
  // requiring the operator to open the Policy overlay first.
  useEffect(() => {
    if (!primaryRepoKey) return;
    void refreshFederationPolicies(primaryRepoKey);
  }, [primaryRepoKey, refreshFederationPolicies]);

  useEffect(() => {
    if (props.overlay !== "policy" || !effectiveAutopilotRepoKey) return;
    if (effectiveAutopilotRepoKey === primaryRepoKey) return;
    void refreshFederationPolicies(effectiveAutopilotRepoKey);
  }, [effectiveAutopilotRepoKey, primaryRepoKey, props.overlay, refreshFederationPolicies]);

  const handleSetPeerAutopilotMode = useCallback(async (request: FactoryViewerSetPeerAutopilotModeRequest): Promise<boolean> => {
    const setPeerMode = api?.setFactoryPeerAutopilotMode;
    if (!setPeerMode || federationPolicyBusy) return false;
    setFederationPolicyBusy(true);
    setAutopilotSavedLabel(undefined);
    setAutopilotError(undefined);
    try {
      const response = await setPeerMode(request);
      if (!response.ok || !response.policy || response.policy.localMode !== request.mode
        || response.policy.repositoryKey !== request.repositoryKey
        || (request.ownerProjectKey && response.policy.ownerProjectKey !== request.ownerProjectKey)) {
        throw new Error("Could not confirm the change on this peer. Refresh its policy.");
      }
      const { policy } = response;
      const { repositoryKey, instanceId } = request;
      setFederationPoliciesByRepo((prev) => {
        const summary = prev[repositoryKey];
        if (!summary) return prev;
        const hosts = summary.hosts.map((host) => {
          if (host.isLocal || host.instanceId !== instanceId || host.ownerProjectKey !== policy.ownerProjectKey) return host;
          return {
            ...host,
            localMode: policy.localMode,
            effectiveMode: policy.effectiveMode,
            policySource: policy.policySource,
            repoPolicyFound: policy.repoPolicyFound,
            tracked: policy.tracked,
          };
        });
        return { ...prev, [repositoryKey]: { ...summary, hosts } };
      });
      setAutopilotSavedLabel(`✓ Updated peer Autopilot · ${modeLabels[request.mode]}`);
      void refreshFederationPolicies(repositoryKey);
      setLocalRefreshNonce((value) => value + 1);
      return true;
    } catch (cause) {
      setAutopilotError(cause instanceof Error ? cause.message : "Could not update peer Autopilot mode.");
      return false;
    } finally {
      setFederationPolicyBusy(false);
    }
  }, [api?.setFactoryPeerAutopilotMode, federationPolicyBusy, refreshFederationPolicies]);

  const handleGoLive = useCallback(async (
    params: {
      projectKey: string;
      projectLabel?: string;
      planProjectKey?: string;
      dispatchedRows: readonly FactoryDryRunPlanRow[];
      linearTeamKey?: string;
    },
    existingReceipt?: FactoryActionReceiptModel,
  ): Promise<{ ok: boolean; error?: string }> => {
    if (!props.deliveryLoop) {
      return { ok: false, error: "Delivery loop is unavailable for this project." };
    }
    const resolvedTarget = resolveConfirmedGoLiveTarget({
      confirmedProjectKey: params.projectKey,
      planProjectKey: params.planProjectKey,
      projects: props.projects,
      fallbackLabel: params.projectLabel,
    });
    if (!resolvedTarget.ok) {
      return { ok: false, error: resolvedTarget.error };
    }
    const targetProject = projectByKey.get(resolvedTarget.projectKey);
    if (!targetProject) {
      return { ok: false, error: "Selected repository is no longer tracked in Factory." };
    }
    const targetLabel = resolvedTarget.projectLabel;
    const targetSnapshot = deliveryLoopState.snapshotsByProject[targetProject.key];
    const actionKey = `golive:${targetProject.key}`;
    const receipt = existingReceipt ?? actionReceipts.begin({
      actionKey,
      verb: "Go live",
      itemTitle: `${targetLabel} delivery loop`,
    });
    receiptMetaByIdRef.current.set(receipt.id, { projectKey: targetProject.key });
    actionReceipts.registerRetryHandler(actionKey, (retriedReceipt) => {
      void handleGoLive(params, retriedReceipt);
    });
    setSelectedReceiptId(receipt.id);
    const ownerLabel = resolveFactoryProjectOwnerHost({
      project: targetProject,
      federationPoliciesByRepo,
      localHost: guided.localHost,
    }).label;
    try {
      const alreadyEnrolled = Boolean(targetSnapshot?.config.enrolled);
      if (!alreadyEnrolled) {
        const enrollRes = await deliveryLoopState.runCommandResult({
          action: "enroll",
          projectKey: targetProject.key,
          ...(params.linearTeamKey ? { linearTeamKey: params.linearTeamKey } : {}),
        });
        if (!enrollRes.ok) {
          const reason = enrollRes.error || "Could not enroll the delivery loop.";
          actionReceipts.fail({
            id: receipt.id,
            failedAt: 1,
            code: "transient",
            reason,
            createdNothing: true,
          });
          return { ok: false, error: reason };
        }
      }
      const liveRes = await deliveryLoopState.runCommandResult({
        action: "set_mode",
        projectKey: targetProject.key,
        mode: "live",
      });
      if (!liveRes.ok) {
        const reason = liveRes.error || "Could not switch delivery loop to Live.";
        actionReceipts.fail({
          id: receipt.id,
          failedAt: 2,
          code: "transient",
          reason,
          createdNothing: true,
        });
        return { ok: false, error: reason };
      }
      actionReceipts.ack(receipt.id, ownerLabel);
      actionReceipts.materialize(receipt.id, {
        label: `Live · ${params.dispatchedRows.length} started`,
      });
      showToast(`${targetLabel}: Delivery loop live · ${params.dispatchedRows.length} queued to start`);
      return { ok: true };
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "Could not switch delivery loop to Live.";
      actionReceipts.fail({
        id: receipt.id,
        failedAt: 1,
        code: /timed? ?out/i.test(reason) ? "timeout" : "transient",
        reason,
        createdNothing: true,
      });
      return { ok: false, error: reason };
    }
  }, [actionReceipts, deliveryLoopState, federationPoliciesByRepo, guided.localHost, projectByKey, props.deliveryLoop, props.projects, showToast]);

  const handleGoToReceiptResult = useCallback((itemId: string, receipt?: FactoryActionReceiptModel) => {
    const meta = receipt ? receiptMetaByIdRef.current.get(receipt.id) : undefined;
    const resolved = resolveFactoryReceiptTargetItem(
      {
        ...(meta?.projectKey ? { projectKey: meta.projectKey } : {}),
        itemId,
        ...(meta?.prNumber !== undefined ? { prNumber: meta.prNumber } : {}),
        ...(meta?.prUrl ? { prUrl: meta.prUrl } : {}),
        ...(meta?.threadRef ? { localThreadRef: meta.threadRef } : {}),
      },
      allQueueItems,
    );
    if (!resolved) {
      if (receipt) setSelectedReceiptId(receipt.id);
      showToast("Waiting for target item to appear in Queue");
      return;
    }
    if (activeSelectedKeys && !activeSelectedKeys.has(resolved.projectKey)) {
      applyScopeFilter(revealFactoryScopeProject(scopeFilter, resolved.projectKey, projectKeys));
    }
    setAcceptedActionReceipt(undefined);
    setSelectedReceiptId(undefined);
    setSelectedProblemKey(undefined);
    setSelectedSetupStep(undefined);
    if (resolved.section === "background") {
      setBoardSelectedRowKey(resolved.id);
      handleSelectHomeView("board");
    } else {
      setSelectedQueueId(resolved.id);
      handleSelectHomeView("queue");
    }
  }, [activeSelectedKeys, allQueueItems, applyScopeFilter, handleSelectHomeView, projectKeys, scopeFilter, showToast]);

  const handleSetRefineryHost = useCallback(async (request: FactoryViewerSetRefineryHostRequest) => {
    const setRefinery = api?.setFactoryRefineryHost;
    if (!setRefinery) return;
    setFederationPolicyBusy(true);
    setAutopilotError(undefined);
    try {
      const result = await setRefinery(request);
      await refreshFederationPolicies(request.repositoryKey);
      const warning = result.failedPeers.length > 0
        ? ` (${result.failedPeers.length} peer${result.failedPeers.length === 1 ? "" : "s"} unreachable)`
        : "";
      setAutopilotSavedLabel(`✓ Refinery epoch ${result.assignment.epoch} saved${warning}`);
    } catch (cause) {
      setAutopilotError(cause instanceof Error ? cause.message : "Could not update Singleton Refinery host.");
    } finally {
      setFederationPolicyBusy(false);
    }
  }, [api?.setFactoryRefineryHost, refreshFederationPolicies]);

  return (
    <FactoryPrStatusStoreContext.Provider value={prStatusStore}>
      <div className="factory-v3-shell">
        <h1 className="factory-sr">Factory board</h1>
        <FactoryViewBar
          scope={activeScope}
          selectedProjectKeys={activeSelectedKeys ?? undefined}
          scopeFilter={scopeFilter}
          projects={props.pickerProjects}
          projectItemCounts={projectItemCounts}
          projectReadErrors={projectReadErrors}
          projectReviewCounts={projectReviewCounts}
          projectLastActivityAt={projectLastActivityAt}
          recentProjectKeys={recentProjectKeys}
          totalItemCount={totalProjectItemCount}
          scopeOpen={scopeOpen}
          onToggleScopeMenu={setScopeOpen}
          onSelectScope={handleSelectScope}
          onCycleScopeProject={handleCycleScopeProject}
          onTrackProject={handleTrackSidebarProject}
          onUntrackProject={props.autopilot && !ownership.holder ? handleUntrackSidebarProject : undefined}
          trackingProjectKey={trackingProjectKey}
          trackingBlocked={Boolean(ownership.holder)}
          onLaunchSetup={api?.factoryProjectSetup ? () => openLaunchSetup(primaryProject?.key) : undefined}
          onAddProject={props.adding?.add}
          addingProject={props.adding?.busy}
          homeView={homeView}
          onSelectHomeView={handleSelectHomeView}
          queueCount={openQueueCount}
          backlogCount={backlogCount}
          dreamingCount={dreamingBadge ?? savedBadge}
          onOpenBrief={canStart && props.submit && briefProject ? () => openBriefForProject() : undefined}
          observedAt={oldestObservedAt}
          readHealth={readHealth.health}
          hasRefreshFailure={hasRefreshFailure}
          refreshFailureText={refreshFailureText}
          onRetryReadSource={(sourceId) => {
            if (sourceId === "local-items") {
              setLocalRefreshNonce((n) => n + 1);
            } else if (sourceId.startsWith("inventory:")) {
              const targetKey = sourceId.slice("inventory:".length);
              const targetProject = projectByKey.get(targetKey);
              if (targetProject) void fleet.readProjects([targetProject], { refresh: true });
            } else {
              handleRefresh();
            }
          }}
          fleetHealth={guided.fleetHealth}
          outsideThreads={[...new Map(scopedDeliveryLoopSnapshots.flatMap((snapshot) =>
            (snapshot.externalThreads ?? []).map((thread) => [thread.threadRef, thread] as const))).values()]}
          onOpenOutsideThread={(threadRef) => void props.openThread(threadRef)}
          fleetHeldCount={scopedDeliveryLoopSnapshots.reduce(
            (count, snapshot) => count + Object.keys(snapshot.dispatchHoldsByIssueId ?? {}).length,
            0,
          )}
          onReviewOutside={() => {
            handleSelectHomeView("backlog");
            setBacklogExternalRequest((request) => request + 1);
          }}
          onShowInStuck={() => {
            handleSelectHomeView("queue");
            const firstProblem = guided.problems[0];
            if (firstProblem) {
              setSelectedReceiptId(undefined);
              setSelectedSetupStep(undefined);
              setLastViewedProblem(firstProblem);
              setSelectedProblemKey(firstProblem.key);
            }
          }}
          busy={fleet.pending || prePrReadState.loading}
          online={online}
          onRefresh={handleRefresh}
          onOpenShortcuts={() => props.setOverlay("keys")}
        />

        {props.listError ? <p className="factory-banner" role="alert">Could not load registered projects.</p> : null}
        {props.adding?.error ? <p className="factory-banner" role="alert">{props.adding.error}</p> : null}
        {!online ? <p className="factory-banner">Network offline. Local branch evidence is still available.</p> : null}
        {fleet.error ? (
          <p className="factory-banner" role="alert">
            {scopedRows.length > 0 ? `${fleet.error} Showing last confirmed evidence.` : fleet.error}
          </p>
        ) : null}
        {autopilotError && !ownership.holder && props.overlay !== "policy" ? <p className="factory-banner" role="alert">{autopilotError}</p> : null}
        {ownership.holder ? (
          <div className="factory-banner factory-owner-banner" data-testid="factory-owner-conflict">
            <div role="status">
              <strong>Owned by {ownership.holder.deviceName}</strong>
              <p>One PwrAgent process tracks projects and dispatches work for this profile.</p>
            </div>
            <button
              type="button"
              className="button button--primary"
              disabled={ownership.takingOver}
              onClick={() => {
                void ownership.takeOver().then((held) => {
                  if (!held) return;
                  setAutopilotError(undefined);
                  props.onRefreshProjects();
                  handleRefresh();
                  showToast("This Mac now owns Factory");
                }, (cause: unknown) => {
                  showToast(cause instanceof Error ? cause.message : "Could not take over Factory.");
                });
              }}
            >
              Make this Mac the owner
            </button>
          </div>
        ) : null}

        <div className="factory-v3-body">
          {homeView === "queue" ? (
            <div
              ref={splitRef}
              className="factory-split"
              data-narrow-pane={narrow ? effectiveNarrowPane : undefined}
              onFocus={(event) => {
                // The Queue control the operator last stood on, to return to.
                const target = event.target as HTMLElement;
                if (target.closest("[data-testid='factory-queue-rail']")) railFocusRef.current = target;
              }}
            >
              <FactoryQueueRail
                partition={partition}
                showRepo={hasMultipleVisibleRepos}
                selectedId={activeQueueItem?.id}
                runtime={mergedRuntimeById}
                hideBots={hideBots}
                onToggleHideBots={handleToggleHideBots}
                remotePrCount={remotePrCount}
                onBrowseRemotePrs={remotePrProjects.length > 0 ? () => props.setOverlay("remotePrs") : undefined}
                untrackedProjects={untrackedSidebarProjects}
                trackingProjectKey={trackingProjectKey}
                trackingBlocked={Boolean(ownership.holder)}
                emptyLocalProjectName={primaryLocalOnly && primaryProject && scopedProjects.length === 1
                  && projectItemCounts.get(primaryProject.key) === 0 ? primaryProject.label : undefined}
                onTrackUntrackedProject={(key) => {
                  const target = props.pickerProjects.find((p) => p.key === key);
                  if (target) handleTrackSidebarProject(target);
                }}
                onAddProject={props.adding?.add}
                needsGroups={needsGroups}
                showQuiet={showQuiet}
                onToggleQuiet={() => setShowQuiet((open) => !open)}
                failedProjects={scopedFailedProjects}
                onRetryProject={(key) => {
                  const project = projectByKey.get(key);
                  if (project) void fleet.readProjects([project], { refresh: true });
                }}
                prePrReadStatus={prePrReadState.error ? {
                  error: prePrReadState.error,
                  lastSuccessAt: prePrReadState.lastSuccessAt,
                  staleCount: partition.prePr.length,
                  busy: prePrReadState.loading,
                  onRetry: retryPrePrRead,
                } : undefined}
                onSelect={handleSelectQueueItem}
                onMergeAll={() => props.setOverlay("mergeAll")}
                onJumpBoard={(subView) => {
                  handleSelectBoardViewMode(subView);
                  handleSelectHomeView("board");
                }}
                onAdoptDraft={(draft) => {
                  setBoardSelectedRowKey(draft.id);
                  handleSelectHomeView("board");
                }}
                rowRefs={rowRefs}
                setupProgress={guided.setupProgress}
                setupProjectName={primaryProject?.label}
                setupSelectedStep={activeSetupStepPane}
                setupRemoteOwnerLabel={primaryProject?.remoteOnly ? guided.setupReceipt?.owner.label : undefined}
                setupLocalOnly={primaryLocalOnly}
                onSelectSetupStep={(stepId) => {
                  setSelectedReceiptId(undefined);
                  setSelectedProblemKey(undefined);
                  setSelectedSetupStep(stepId);
                }}
                onDismissSetup={() => {
                  if (primaryProject) {
                    guided.dismissSetup(primaryProject.key);
                    setSelectedSetupStep(undefined);
                  }
                }}
                receipts={scopedActionReceipts}
                selectedReceiptId={activeSelectedReceipt?.id}
                onSelectReceipt={(receiptId) => {
                  setSelectedProblemKey(undefined);
                  setSelectedSetupStep(undefined);
                  setSelectedReceiptId(receiptId);
                }}
                onDismissReceipt={(receiptId) => {
                  actionReceipts.dismiss(receiptId);
                  if (selectedReceiptId === receiptId) setSelectedReceiptId(undefined);
                }}
                onRetryReceipt={(receipt: FactoryActionReceiptModel) => {
                  const retried = actionReceipts.retryAndExecute(receipt.id);
                  if (retried) setSelectedReceiptId(retried.id);
                }}
                onOpenReceiptThread={(receipt) => {
                  const metaThreadRef = receiptMetaByIdRef.current.get(receipt.id)?.threadRef;
                  if (metaThreadRef) {
                    void props.openThread(metaThreadRef);
                    return;
                  }
                  if (receipt.itemId) {
                    const matched = itemById.get(receipt.itemId);
                    const ref = matched?.localItem?.threadRef ?? matched?.row.linkedThread?.threadRef;
                    if (ref) void props.openThread(ref);
                  }
                }}
                onGoToReceiptResult={handleGoToReceiptResult}
                onRefreshReads={handleRefresh}
                problems={guided.problems}
                selectedProblemKey={activeSelectedProblem?.key}
                onSelectProblem={(problemKey) => {
                  const matched = guided.problems.find((p) => p.key === problemKey);
                  if (matched) setLastViewedProblem(matched);
                  setSelectedReceiptId(undefined);
                  setSelectedSetupStep(undefined);
                  setSelectedProblemKey(problemKey);
                }}
                localItemsStale={readHealth.sourcesById["local-items"] && !readHealth.sourcesById["local-items"]!.ok
                  ? {
                    lastSuccessAt: readHealth.sourcesById["local-items"]!.lastSuccessAt,
                    error: readHealth.sourcesById["local-items"]!.error,
                    retrying: prePrReadState.loading,
                  }
                  : undefined}
                onRetryLocalItems={() => setLocalRefreshNonce((n) => n + 1)}
              />
              {narrow && effectiveNarrowPane === "detail" ? (
                <FactoryNarrowDetailBar
                  queueCount={visibleRailOrder.length}
                  position={activeQueueItem && !activeSelectedReceipt && !activeSelectedProblem && !activeSetupStepPane
                    ? visibleRailOrder.findIndex((item) => item.id === activeQueueItem.id)
                    : -1}
                  onBack={showNarrowQueue}
                  onStep={stepNarrowDetail}
                />
              ) : null}
              {activeSelectedReceipt ? (
                <section ref={detailPaneRef} className="factory-drawer" aria-label="Action progress" tabIndex={-1}>
                  <div className="factory-drawer-v3__scroll">
                    <div className="factory-setup-step">
                      <header className="factory-setup-step__head">
                        <span className="factory-eyebrow">
                          {activeSelectedReceipt.verb} · {formatFactoryAgeCompact(activeSelectedReceipt.requestedAt, Date.now())}
                        </span>
                        <h2>{activeSelectedReceipt.itemTitle}</h2>
                      </header>
                      <FactoryActionReceipt
                        receipt={activeSelectedReceipt}
                        variant="pane"
                        onRetry={(receipt) => {
                          const retried = actionReceipts.retryAndExecute(receipt.id);
                          if (retried) setSelectedReceiptId(retried.id);
                        }}
                        onOpenThread={(receipt) => {
                          const metaThreadRef = receiptMetaByIdRef.current.get(receipt.id)?.threadRef;
                          if (metaThreadRef) {
                            void props.openThread(metaThreadRef);
                            return;
                          }
                          if (receipt.itemId) {
                            const matched = itemById.get(receipt.itemId);
                            const ref = matched?.localItem?.threadRef ?? matched?.row.linkedThread?.threadRef;
                            if (ref) void props.openThread(ref);
                          }
                        }}
                        onGoToResult={handleGoToReceiptResult}
                        onRefresh={handleRefresh}
                        onCopyDiagnostics={(text) => {
                          void copyText(text).then(() => showToast("Diagnostics copied"), () => undefined);
                        }}
                      />
                      <FactoryAttemptHistory
                        attempts={actionReceipts.attemptsForItem(activeSelectedReceipt.itemId ?? activeSelectedReceipt.actionKey)}
                        onOpenResult={(itemId) => handleGoToReceiptResult(itemId)}
                        onCopyDiagnostics={(text) => {
                          void copyText(text).then(() => showToast("Diagnostics copied"), () => undefined);
                        }}
                      />
                    </div>
                  </div>
                </section>
              ) : activeSelectedProblem ? (
                <section ref={detailPaneRef} className="factory-drawer" aria-label="Problem details" tabIndex={-1}>
                  <div className="factory-drawer-v3__scroll">
                    <FactoryProblemDetail
                      problem={activeSelectedProblem}
                      resolved={activeProblemIsResolved}
                      onAction={(actionId, problem) => {
                        const targetItem = problem.subjectItemId ? itemById.get(problem.subjectItemId) : undefined;
                        if (actionId === "retry_read") {
                          handleRefresh();
                        } else if (actionId === "reconnect") {
                          handleRefresh();
                          showToast(`Reconnecting to ${problem.owner.label}…`);
                        } else if (actionId === "move_refinery_local" && primaryRepoKey) {
                          const policy = federationPoliciesByRepo[primaryRepoKey];
                          const localHost = policy?.hosts.find((h) => h.isLocal);
                          if (localHost) {
                            void handleSetRefineryHost({
                              repositoryKey: primaryRepoKey,
                              mode: "pinned",
                              hostInstanceId: localHost.instanceId,
                              hostLabel: localHost.instanceLabel,
                            });
                          } else {
                            props.openPolicyOverlay(primaryProject?.key);
                          }
                        } else if (actionId === "handoff_local") {
                          if (targetItem?.localItem?.threadRef) {
                            void props.openThread(targetItem.localItem.threadRef);
                          } else {
                            props.openPolicyOverlay(targetItem?.projectKey ?? primaryProject?.key);
                          }
                        } else if (actionId === "retry") {
                          const nextStep = targetItem?.localItem?.disposition.nextStep;
                          if (targetItem?.localItem && nextStep) {
                            void handleAdvanceLocalStep(targetItem.localItem, { stepId: nextStep.step.id });
                          } else {
                            handleRefresh();
                            showToast(`Refreshing ${problem.title}…`);
                          }
                        } else if (actionId === "start_fix_thread" && targetItem) {
                          if (targetItem.row.pr && canStart && props.submit) {
                            openBriefForProject(
                              targetItem.projectKey,
                              `Fix failing CI checks on PR #${targetItem.row.pr.number} (${targetItem.row.title}).`,
                            );
                          } else if (targetItem.section === "background") {
                            setSelectedProblemKey(undefined);
                            setBoardSelectedRowKey(targetItem.id);
                            handleSelectHomeView("board");
                          } else {
                            setSelectedProblemKey(undefined);
                            setSelectedQueueId(targetItem.id);
                          }
                        } else if (actionId === "snooze" && targetItem) {
                          snoozeItem(targetItem);
                        } else if (actionId === "open_thread" && targetItem) {
                          const ref = targetItem.localItem?.threadRef ?? targetItem.row.linkedThread?.threadRef;
                          if (ref) {
                            void props.openThread(ref);
                          } else if (targetItem.section === "background") {
                            setSelectedProblemKey(undefined);
                            setBoardSelectedRowKey(targetItem.id);
                            handleSelectHomeView("board");
                          } else {
                            setSelectedProblemKey(undefined);
                            setSelectedQueueId(targetItem.id);
                          }
                        }
                      }}
                      onCopyDiagnostics={(text) => {
                        void copyText(text).then(() => showToast("Diagnostics copied"), () => undefined);
                      }}
                    />
                  </div>
                </section>
              ) : activeSetupStepPane && primaryProject && guided.setupReceipt && guided.setupPlan ? (
                <section ref={detailPaneRef} className="factory-drawer" aria-label="Factory setup" tabIndex={-1}>
                  <div className="factory-drawer-v3__scroll">
                    <FactorySetupStepPane
                      key={primaryProject.key}
                      stepId={activeSetupStepPane}
                      projectName={primaryProject.label}
                      ownerLabel={guided.setupReceipt.owner.label}
                      receipt={guided.setupReceipt}
                      prTiming={primaryPrTiming}
                      localOnly={primaryLocalOnly}
                      openPrAuthority={primaryOpenPr}
                      openPrRequest={primaryRepoWorkflow ? factoryOpenPrAuthority(primaryRepoWorkflow.steps.find((step) => step.kind === "open_pr")) : undefined}
                      localBaseBranch={autopilotSnapshots[primaryProject.key]?.policy.source.ref}
                      verifyPolicy={autopilotSnapshots[primaryProject.key]?.policy.verify}
                      verifyCommands={autopilotSnapshots[primaryProject.key]?.policy.verify.commands}
                      openPrCeiling={projectWorkflowLibrary.assignments[primaryProject.key]?.openPrAuthority ?? primaryOpenPr}
                      resolveOpenPrAuthority={primaryProject.origin && !primaryProject.remoteOnly && api?.saveFactoryWorkflowLibrary
                        ? resolvePrimaryOpenPr : undefined}
                      intakeSources={guided.setupIntakeSources}
                      connectionReceipt={trackerReturnReceipt?.projectKey === primaryProject.key ? trackerReturnReceipt.text : undefined}
                      worktreePoolSize={props.deliveryLoop && !guided.setupReceipt.remote
                        ? primaryDeliveryLoopSnapshot?.config.worktreePoolSize ?? autopilotSnapshots[primaryProject.key]?.policy.worktreePoolSize ?? 0
                        : undefined}
                      linearScope={props.deliveryLoop && primaryDeliveryLoopSnapshot ? {
                        linearTeamKey: primaryDeliveryLoopSnapshot.config.linearTeamKey ?? null,
                        linearProjectId: primaryDeliveryLoopSnapshot.config.linearProjectId ?? null,
                      } : undefined}
                      linearScopeFromRepo={primaryDeliveryLoopSnapshot?.configSources?.linearScope === "repo"}
                      atlassianScope={props.deliveryLoop && primaryDeliveryLoopSnapshot && isAtlassianConfigured(primaryDeliveryLoopSnapshot)
                        ? atlassianScopeFromSnapshot(primaryDeliveryLoopSnapshot)
                        : undefined}
                      atlassianScopeFromRepo={primaryDeliveryLoopSnapshot?.configSources?.atlassianScope === "repo"}
                      atlassianPrdScope={primaryDeliveryLoopSnapshot?.atlassianPrdScope}
                      plan={guided.setupPlan}
                      gates={guided.setupGates}
                      authority={guided.setupAuthority}
                      firstWork={!primaryProject.remoteOnly && props.deliveryLoop ? (
                        <FactoryFirstWork
                          key={primaryProject.key}
                          snapshot={primaryDeliveryLoopSnapshot}
                          projectKey={primaryProject.key}
                          projectLabel={primaryProject.label}
                          busy={deliveryLoopState.busy}
                          runCommand={deliveryLoopState.runCommandResult}
                          localOnly={primaryLocalOnly}
                          showBlocker
                          onReviewDispatch={() => handleSelectHomeView("backlog")}
                          onOpenThread={(ref) => void props.openThread(ref)}
                        />
                      ) : undefined}
                      planBusy={deliveryLoopState.busy}
                      saving={setupSaving}
                      authorityDisabled={Boolean(ownership.holder || (!primaryProject.remoteOnly && !setupSnapshot))}
                      onChoosePeer={manageInPeers ? () => props.openPolicyOverlay(primaryProject.key) : undefined}
                      peerHosts={manageInPeers ? setupPolicy?.hosts : undefined}
                      modeControls={setupSnapshot ? localModeControls(setupSnapshot) : undefined}
                      autopilotMode={setupSnapshot?.policy.autopilot.mode ?? setupPeer?.effectiveMode ?? "off"}
                      loopLive={Boolean(primaryDeliveryLoopSnapshot?.config.enrolled && primaryDeliveryLoopSnapshot.config.mode === "live")}
                      wipCap={guided.setupPlan.wip.cap}
                      stageWipCap={primaryDeliveryLoopSnapshot?.config.caps.stageWip?.implement}
                      onAdvanceStep={(nextStep) => setSelectedSetupStep(nextStep)}
                      onConnectTracker={(tracker) => handleConnectTracker(tracker, {
                        projectKey: primaryProject.key,
                        projectLabel: primaryProject.label,
                        step: activeSetupStepPane,
                      })}
                      onUseAnotherCheckout={props.adding?.add}
                      onRetryFirstRead={handleRefresh}
                      onSaveWorkflowAndIntake={({ prTiming, enabledSourceIds, worktreePoolSize, linearScope, atlassianScope }) => {
                        if (setupSaving) return;
                        setSetupSaving(true);
                        void (async () => {
                          try {
                            if (!api?.saveFactoryWorkflowLibrary || !props.deliveryLoop) {
                              showToast("Workflow and intake settings are unavailable.");
                              return;
                            }
                            const targetWorkflowId = primaryLocalOnly ? BUILTIN_LOCAL_DELIVERY_WORKFLOW_ID : prTiming === "late"
                              ? BUILTIN_PR_LATE_WORKFLOW_ID
                              : BUILTIN_PR_EARLY_WORKFLOW_ID;
                            const baseLib: FactoryWorkflowLibrarySnapshot = {
                              workflows: Array.isArray(workflowLibrary?.workflows) ? workflowLibrary.workflows : [],
                              snippets: Array.isArray(workflowLibrary?.snippets) ? workflowLibrary.snippets : [],
                              assignments: workflowLibrary?.assignments ?? {},
                            };
                            const wfOk = await handleSaveWorkflowLibrary({
                              ...baseLib,
                              assignments: {
                                ...baseLib.assignments,
                                [primaryProject.key]: baseLib.assignments[primaryProject.key]?.workflowId === targetWorkflowId
                                  ? baseLib.assignments[primaryProject.key]!
                                  : { workflowId: targetWorkflowId,
                                  openPrAuthority: baseLib.assignments[primaryProject.key]?.openPrAuthority },
                              },
                            });
                            if (!wfOk) return;
                            const savedConfig = primaryDeliveryLoopSnapshot?.config;
                            if (linearScope && savedConfig) {
                              const teamChanged = linearScope.linearTeamKey !== (savedConfig.linearTeamKey ?? null);
                              const projectChanged = linearScope.linearProjectId !== (savedConfig.linearProjectId ?? null);
                              if (teamChanged || projectChanged) {
                                const result = await deliveryLoopState.runCommandResult({
                                  action: "set_linear_scope",
                                  projectKey: primaryProject.key,
                                  ...(teamChanged ? { linearTeamKey: linearScope.linearTeamKey } : {}),
                                  ...(teamChanged || projectChanged ? { linearProjectId: linearScope.linearProjectId } : {}),
                                });
                                if (!result.ok) {
                                  showToast(result.error || "Could not save Linear scope.");
                                  return;
                                }
                              }
                            }
                            const atlassianChanges = atlassianScope && primaryDeliveryLoopSnapshot
                              ? atlassianScopeChanges(atlassianScopeFromSnapshot(primaryDeliveryLoopSnapshot), atlassianScope)
                              : undefined;
                            if (atlassianChanges) {
                              const result = await deliveryLoopState.runCommandResult({
                                action: "set_atlassian_scope",
                                projectKey: primaryProject.key,
                                ...atlassianChanges,
                              });
                              if (!result.ok) {
                                showToast(result.error || "Could not save Jira scope.");
                                return;
                              }
                            }
                            if (worktreePoolSize !== undefined) {
                              const poolResult = await deliveryLoopState.runCommandResult({
                                action: "set_worktree_pool_size", projectKey: primaryProject.key, worktreePoolSize,
                              });
                              if (!poolResult.ok) {
                                showToast(poolResult.error || "Could not save the worktree pool size.");
                                return;
                              } else if (poolResult.snapshot.worktreePool?.cleanupWarning) {
                                showToast(`Pool size saved. ${poolResult.snapshot.worktreePool.cleanupWarning}`);
                              }
                            }
                            const result = await deliveryLoopState.runCommandResult({
                              action: "set_trackers",
                              projectKey: primaryProject.key,
                              enabledTrackers: trackersToSave(
                                enabledSourceIds,
                                guided.setupIntakeSources.some((source) => source.kind === "atlassian"),
                                savedConfig?.enabledTrackers,
                              ),
                              redMainEnabled: enabledSourceIds.includes("github-ci"),
                              completeWorkflowSetup: true,
                            });
                            if (!result.ok) {
                              showToast(result.error || "Could not save intake sources.");
                              return;
                            }
                            if (primaryProjectKeyRef.current === primaryProject.key) {
                              setSelectedSetupStep("dry-run");
                            }
                          } finally {
                            setSetupSaving(false);
                          }
                        })();
                      }}
                      onEditWorkflow={() => props.openPolicyOverlay(primaryProject.key)}
                      onRerunPlan={props.deliveryLoop
                        ? () => {
                          void deliveryLoopState.runCommand({
                            action: "evaluate_tick",
                            dryRunOverride: true,
                            projectKey: primaryProject.key,
                          });
                        }
                        : undefined}
                      onApprovePlan={() => {
                        if (guided.setupPlan) {
                          guided.markPlanReviewed(primaryProject.key, guided.setupPlan.computedAt);
                        }
                      }}
                      onSaveAuthority={({ mode, loopLive, wipCap, openPrAuthority }) => {
                        if (setupSaving) return;
                        setSetupSaving(true);
                        void (async () => {
                          try {
                            const snapshot = autopilotSnapshots[primaryProject.key];
                            if (ownership.holder || (!primaryProject.remoteOnly && (!props.autopilot || !snapshot
                              || (mode && !localModeControls(snapshot).allowed.includes(mode))))) {
                              showToast("Check the project owner and mode in Autopilot before saving.");
                              return;
                            }
                            if (openPrAuthority && !primaryProject.remoteOnly) {
                              const saved = await handleSaveWorkflowLibrary(withProjectOpenPrAuthority(projectWorkflowLibrary, primaryProject.key, openPrAuthority));
                              if (!saved) return;
                            }
                            let policyOk = true;
                            if (primaryProject.remoteOnly && mode) {
                              if (!primaryRepoKey || !setupPeer?.ownerProjectKey || !canEditPeerMode(setupPeer)) {
                                props.openPolicyOverlay(primaryProject.key);
                                showToast("Choose an available checkout in Autopilot → Peers.");
                                return;
                              }
                              policyOk = await handleSetPeerAutopilotMode({
                                repositoryKey: primaryRepoKey,
                                instanceId: setupPeer.instanceId,
                                mode,
                                ownerProjectKey: setupPeer.ownerProjectKey,
                              });
                            } else if (!primaryProject.remoteOnly && props.autopilot && mode) {
                              policyOk = await handleUpdateLocalPolicy(primaryProject.key, { autopilotMode: mode });
                            }
                            if (!policyOk) {
                              showToast("Could not save Autopilot authority.");
                              return;
                            }
                            if (props.deliveryLoop) {
                              if (wipCap !== guided.setupPlan?.wip.cap) {
                                const savedCap = await deliveryLoopState.runCommandResult({
                                  action: "update_caps", projectKey: primaryProject.key, caps: { perTick: { implement: wipCap } },
                                });
                                if (!savedCap.ok) {
                                  showToast(savedCap.error);
                                  return;
                                }
                              }
                              if (loopLive && !primaryDeliveryLoopSnapshot?.config.enrolled) {
                                const enroll = await deliveryLoopState.runCommandResult({
                                  action: "enroll", projectKey: primaryProject.key,
                                });
                                if (!enroll.ok) {
                                  showToast(enroll.error);
                                  return;
                                }
                              }
                              const saved = await deliveryLoopState.runCommandResult({
                                action: "set_mode",
                                projectKey: primaryProject.key,
                                mode: loopLive ? "live" : "dry_run",
                                completeAuthoritySetup: true,
                              });
                              if (!saved.ok) {
                                showToast(saved.error);
                                return;
                              }
                            }
                            if (primaryProjectKeyRef.current === primaryProject.key) {
                              setSelectedSetupStep(primaryProject.remoteOnly ? undefined : "first-work");
                            }
                            showToast(manageInPeers ? "Setup saved. Peer modes were not changed." : "Factory authority saved");
                          } finally {
                            setSetupSaving(false);
                          }
                        })();
                      }}
                      onCopyDiagnostics={(text) => {
                        void copyText(text).then(() => showToast("Diagnostics copied"), () => undefined);
                      }}
                    />
                  </div>
                </section>
              ) : activeQueueItem ? (
                renderDrawer(activeQueueItem, false)
              ) : receiptHoldsQueueDrawer && acceptedActionReceipt ? (
                <FactoryAcceptedActionReceiptView
                  receipt={acceptedActionReceipt}
                  resolution={acceptedReceiptResolution}
                  onOpenThread={(ref) => void props.openThread(ref)}
                  onViewInBoard={acceptedReceiptResolution?.status === "materialized_in_board"
                    ? () => {
                      setBoardSelectedRowKey(acceptedReceiptResolution.targetItemId);
                      setAcceptedActionReceipt(undefined);
                      handleSelectHomeView("board");
                    }
                    : undefined}
                  onRefresh={handleRefresh}
                  onDismiss={() => setAcceptedActionReceipt(undefined)}
                />
              ) : queueIsEmpty && guided.setupProgress && guided.setupProgress.doneCount >= guided.setupProgress.steps.length && guided.setupAuthority ? (
                <section className="factory-drawer" aria-label="Watching">
                  <div className="factory-drawer-v3__scroll">
                    <FactoryWatchingSummary
                      sources={guided.setupIntakeSources}
                      authority={guided.setupAuthority}
                      lastReadAt={oldestObservedAt}
                      now={Date.now()}
                      onOpenBacklog={() => handleSelectHomeView("backlog")}
                    />
                  </div>
                </section>
              ) : (
                <section className="factory-drawer factory-drawer--empty" aria-label="Decision">
                  <div className="factory-drawer-v3__scroll">
                    <p className="factory-context">
                      When something needs you, its proof and the one decision appear here.
                    </p>
                  </div>
                </section>
              )}
            </div>
          ) : homeView === "board" ? (
            <div className="factory-board-v3">
              {(() => {
                const localRows = scopedRows.filter((row) => Boolean(row.localItem));
                const localRowCount = localRows.length;
                const prRowCount = scopedRows.length - localRowCount;
                const boardPrePrLabels = resolveFactoryPrePrHostLabels(
                  localRows.map((row) => row.localItem!),
                  scopeRemoteOnlyInfo,
                );
                const singleRepo = singleProject
                  ? fleet.entriesByProject.get(singleProject.key)?.repository
                  : undefined;
                const repositorySlug = singleRepo
                  ? `${singleRepo.owner}/${singleRepo.name}`
                  : singleProject?.origin
                    ? `${singleProject.origin.owner}/${singleProject.origin.repository}`
                    : undefined;
                return (
                  <FactoryBoardBar
                    viewMode={boardViewMode}
                    onSelectViewMode={handleSelectBoardViewMode}
                    summary={`${prRowCount} ${prRowCount === 1 ? "pull request" : "pull requests"}${
                      localRowCount > 0 ? ` · ${localRowCount} ${boardPrePrLabels.boardCountSuffix}` : ""
                    }`}
                    repositorySlug={repositorySlug}
                    batchLabel={unstartedPrepareItems.length === 0
                      ? undefined
                      : actionablePrepareCount > 0
                        ? `Fix & review ${actionablePrepareCount} unstarted…`
                        : "Fix & review…"}
                    onOpenBatch={() => props.setOverlay("prepare")}
                  />
                );
              })()}

              {prePrReadState.error ? (
                <div
                  className="factory-prepr-error factory-prepr-error--board"
                  role="alert"
                  data-testid="factory-prepr-read-error"
                >
                  <div className="factory-prepr-error__body">
                    <strong className="factory-prepr-error__title">
                      Couldn&apos;t refresh pre-PR work
                    </strong>
                    <p className="factory-prepr-error__detail">
                      {partition.prePr.length > 0 && prePrReadState.lastSuccessAt !== undefined
                        ? `Showing cached pre-PR rows from ${formatRelativeTime(prePrReadState.lastSuccessAt)}. `
                        : "Pre-PR rows may be missing until this read succeeds. "}
                      {prePrReadState.error}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="button button--secondary factory-btn--sm"
                    disabled={prePrReadState.loading}
                    onClick={retryPrePrRead}
                  >
                    {prePrReadState.loading ? "Retrying…" : "Retry"}
                  </button>
                </div>
              ) : null}

              <div
                className="factory-workspace factory-board-v3__workspace"
                data-drawer={boardDrawerOpen}
                data-board-layout={boardDrawerOpen && boardViewMode === "kanban" ? "rail" : undefined}
              >
                <section
                  className="factory-queue"
                  data-view={boardViewMode}
                  aria-label="Outcomes"
                  tabIndex={-1}
                  ref={queueRef}
                  onKeyDown={(event) => moveBoardFocus(event, boardViewMode)}
                >
                  {fleet.pending && scopedRows.length === 0 ? (
                    <p className="factory-queue-note">Reading pull requests…</p>
                  ) : scopedRows.length === 0 ? (
                    <div className="factory-empty">
                      <h2>No open pull requests</h2>
                      <p>Open a pull request and refresh, or read a local branch below.</p>
                    </div>
                  ) : boardViewMode === "kanban" ? (
                    <FactoryKanbanView
                      key={activeScope}
                      rows={scopedRows}
                      selectedKey={activeBoardItem?.row.key}
                      preparedPrUrls={federationTodos.preparedPrUrls}
                      projectLabelsByRowKey={projectLabelsByRowKey}
                      remoteOnlyHostLabel={scopeRemoteOnlyInfo.remoteOnlyHostLabel}
                      isRemoteOnly={scopeRemoteOnlyInfo.isRemoteOnly}
                      drawerOpen={boardDrawerOpen}
                      onSelect={(row) => openBoardDrawer(row.key)}
                    />
                  ) : (
                    <FactoryTimelineView
                      key={activeScope}
                      rows={scopedRows}
                      observedAt={oldestObservedAt}
                      pending={fleet.pending}
                      selectedKey={activeBoardItem?.row.key}
                      localMachineLabel={federationTodos.localMachineLabel}
                      onSelect={(row) => openBoardDrawer(row.key)}
                      onOpenThread={(threadRef) => void props.openThread(threadRef)}
                    />
                  )}

                  {(() => {
                    const branchProject = singleProject ?? (props.projects.length === 1 ? primaryProject : undefined);
                    if (!branchProject?.origin) return null;
                    const repoId = fleet.entriesByProject.get(branchProject.key)?.inventory?.repository.id;
                    return (
                      <details className="factory-scope">
                        <summary>Read a local branch</summary>
                        <FactoryBranchForm
                          scope={{ projectKey: branchProject.key, repository: branchProject.origin.repository }}
                          busy={fleet.pending}
                          observedRepository={repoId
                            ? {
                              scope: { projectKey: branchProject.key, repository: branchProject.origin.repository },
                              id: repoId,
                            }
                            : undefined}
                          onRead={(_scope, candidate) => {
                            setBoardSelectedRowKey(undefined);
                            void fleet.readLocalBranch(branchProject, candidate);
                          }}
                        />
                      </details>
                    );
                  })()}
                </section>

                {receiptHoldsBoardDrawer && acceptedActionReceipt ? (
                  <FactoryAcceptedActionReceiptView
                    drawerRef={drawerRef}
                    receipt={acceptedActionReceipt}
                    resolution={acceptedReceiptResolution}
                    onOpenThread={(ref) => void props.openThread(ref)}
                    onViewInBoard={acceptedReceiptResolution?.status === "materialized_in_board"
                      ? () => {
                        setBoardSelectedRowKey(acceptedReceiptResolution.targetItemId);
                        setAcceptedActionReceipt(undefined);
                      }
                      : undefined}
                    onRefresh={handleRefresh}
                    onDismiss={() => {
                      setAcceptedActionReceipt(undefined);
                      closeBoardDrawer();
                    }}
                  />
                ) : activeBoardItem ? (
                  renderDrawer(activeBoardItem, true)
                ) : null}
              </div>
            </div>
          ) : homeView === "backlog" ? (
            <FactoryBacklogView
              verifyRecovery={<FactoryVerifyBacklog
                items={localItems.filter(item => activeScope === "all"
                  ? !activeSelectedKeys || activeSelectedKeys.has(item.projectKey)
                  : item.projectKey === activeScope)}
                api={api} refresh={retryPrePrRead} loading={prePrReadState.loading}
                error={prePrReadState.error} openThread={props.openThread}
              />}
              scope={activeScope}
              selectedProjectKeys={activeSelectedKeys ?? undefined}
              preFiltered={true}
              projects={props.projects}
              todos={backlogTodos}
              peerLabels={federationTodos.sharedTodos.peerLabels}
              disconnectedInstanceIds={federationTodos.sharedTodos.disconnectedInstanceIds}
              localInstanceId={federationTodos.localInstanceId}
              localMachineLabel={federationTodos.localMachineLabel}
              startHostOptions={federationTodos.startHostOptions}
              deliveryLoopSnapshot={primaryProjectKey ? deliveryLoopState.snapshotsByProject[primaryProjectKey] : undefined}
              deliveryLoopSnapshots={scopedDeliveryLoopSnapshots}
              deliveryLoopBusy={deliveryLoopState.busy}
              deliveryLoopProject={primaryProject}
              linearTeamKey={autopilotSnapshots[primaryProjectKey ?? ""]?.policy.intake.linearTeam}
              linearTeamByProject={linearTeamByProject}
              onJumpToPr={(prNumber, projectKey, prUrl) => {
                const targetProjectKey = projectKey ?? primaryProjectKey;
                const match = allQueueItems.find((entry) => (
                  entry.row.pr?.number === prNumber
                  && (!targetProjectKey || entry.projectKey === targetProjectKey)
                ));
                if (!match) {
                  if (prUrl) openExternalUrl(prUrl);
                  return;
                }
                if (activeSelectedKeys && !activeSelectedKeys.has(match.projectKey)) {
                  applyScopeFilter(revealFactoryScopeProject(scopeFilter, match.projectKey, projectKeys));
                }
                if (match.section === "background") {
                  setBoardSelectedRowKey(match.id);
                  handleSelectHomeView("board");
                } else {
                  setSelectedQueueId(match.id);
                  handleSelectHomeView("queue");
                }
              }}
              onDeliveryLoopCommand={props.deliveryLoop ? deliveryLoopState.runCommandResult : undefined}
              desktopApi={api ?? undefined}
              onOpenDreaming={openDreaming}
              onPromoteToBrief={canStart && props.submit ? handlePromoteBacklogToBrief : undefined}
              onOpenThread={(ref) => void props.openThread(ref)}
              onTodosRefresh={federationTodos.sharedTodos.refresh}
              threadStalenessByKey={factoryThreadStalenessByKey}
              autopilotSnapshot={primaryProjectKey ? autopilotSnapshots[primaryProjectKey] : undefined}
              autopilotSnapshotsByProject={autopilotSnapshots}
              federationPolicySummary={primaryRepoKey ? federationPoliciesByRepo[primaryRepoKey] : undefined}
              federationPoliciesByRepo={federationPoliciesByRepo}
              attemptsByItem={actionReceipts.attemptsByItem}
              readHealthBySource={readHealth.sourcesById}
              onGoLive={handleGoLive}
              authority={guided.setupAuthority}
              onActiveProjectChange={setActiveBacklogProjectKey}
              externalFilterRequest={backlogExternalRequest > backlogExternalHandled ? backlogExternalRequest : undefined}
              onExternalFilterRequestHandled={setBacklogExternalHandled}
              onConnectTracker={(tracker) => {
                const projectKey = activeBacklogProjectKey ?? primaryProjectKey;
                if (!projectKey) return;
                handleConnectTracker(tracker, {
                  projectKey,
                  projectLabel: projectByKey.get(projectKey)?.label,
                });
              }}
              openPrAuthorityForProject={(key) => {
                const project = projectByKey.get(key);
                if (!project?.origin || project.remoteOnly) return undefined;
                return factoryOpenPrAuthority(resolveEffectiveProjectWorkflow(
                  key, projectWorkflowLibrary, autopilotSnapshots[key]?.policy.workflow,
                ).steps.find((step) => step.kind === "open_pr"));
              }}
              onTakeOverOwner={() => {
                void ownership.takeOver().then((held) => {
                  if (held) handleRefresh();
                }, (cause: unknown) => showToast(cause instanceof Error ? cause.message : String(cause)));
              }}
              onOpenProjectPolicy={(key, section) => {
                setInitialPolicySection(section);
                props.openPolicyOverlay(key);
              }}
            />
          ) : null}
          {visitedDreaming && api && <FactoryDreaming pickerProjects={props.pickerProjects} scopeIdentity={scopeIdentity} api={api} projects={props.projects}
            active={homeView === "dreaming"} initialScope={initialDreamingScope} onCount={setDreamingBadge}
            current={scopedProjects} focusCard={dreamingCard} backends={backendCatalogs.local} failures={projectReadErrors} />}
        </div>

        {/* Overlays */}
        {props.overlay === "mergeAll" && props.mergePr ? (
          <FactoryMergeAllSheet
            items={openReadyItems}
            held={partition.batchPlan.held}
            mergePullRequest={props.mergePr}
            onMerged={(itemId, mergeCommitSha) => {
              const target = itemById.get(itemId);
              patchRuntime(itemId, {
                phase: "merged",
                mergeCommitSha,
                error: undefined,
                currentHeadOid: undefined,
                tombLabel: `Merged into ${target?.baseRef ?? "main"}`,
              });
              setLocalRefreshNonce((n) => n + 1);
            }}
            onQueued={(itemId, message) => {
              patchRuntime(itemId, {
                phase: "queued",
                error: undefined,
                currentHeadOid: undefined,
                tombLabel: "Queued in merge queue",
                liveLabel: message,
              });
            }}
            onRefused={(itemId, message, currentHeadOid) => {
              patchRuntime(itemId, { phase: "failed", error: message, currentHeadOid });
            }}
            onClose={props.closeOverlay}
          />
        ) : null}

        {props.overlay === "brief" && briefProject && api ? (
          <FactorySlideover
            title="New brief"
            titleId="factory-brief-title"
            testId="factory-brief"
            onClose={props.closeOverlay}
            footer={(
              <span>
                Lands in{" "}
                <button
                  type="button"
                  className="factory-link-btn"
                  onClick={() => {
                    props.closeOverlay();
                    handleSelectHomeView("board");
                  }}
                >
                  Board → Draft / Building
                </button>
              </span>
            )}
          >
            <FactoryProjectBrief
              project={briefProject}
              projects={props.projects}
              projectActivity={projectLastActivityAt}
              onSelectProject={setBriefProjectKey}
              api={api}
              backends={backendCatalogs.local}
              initialBrief={briefDraft?.text}
              initialBriefNonce={briefDraft?.nonce}
              onOpenDecisions={() => {
                props.closeOverlay();
                handleSelectHomeView("backlog");
              }}
              onOpenBoard={() => {
                props.closeOverlay();
                handleSelectHomeView("board");
              }}
            />
          </FactorySlideover>
        ) : null}

        {/* Keep one modal mounted across project controls so its original opener survives. */}
        {props.overlay === "launch" && api ? (
          <FactorySlideover title="PR Late setup" titleId="factory-launch-title" onClose={props.closeOverlay}>
            <FactoryLaunchSetup api={api} projects={props.pickerProjects} initialProjectKey={launchProjectKey}
              items={localItems} snippets={workflowLibrary?.snippets ?? []}
              onSaved={(saved) => {
                if (saved.tracked) props.onMarkProjectTracked(saved.projectKey);
                else props.onMarkProjectUntracked(saved.projectKey);
                setWorkflowLibraryRefreshNonce((n) => n + 1);
                setLocalRefreshNonce((n) => n + 1);
                setAutopilotRefreshNonce((n) => n + 1);
              }}
              onPolicy={(key) => {
                setInitialPolicySection("mode");
                props.openPolicyOverlay(key);
              }} />
          </FactorySlideover>
        ) : props.overlay === "policy" && effectiveAutopilotProject ? (
          <FactorySlideover
            title="Autopilot"
            titleId="factory-policy-title"
            testId="factory-policy-slideover"
            onClose={props.closeOverlay}
            footer={(
              <>
                <span className={autopilotSavedLabel ? "factory-ap-saved" : undefined} data-testid="factory-ap-save-status">
                  {autopilotBusy || federationPolicyBusy ? "Saving…" : autopilotSavedLabel
                    ?? (effectiveAutopilotProject.remoteOnly ? "Peer changes save on that machine." : "Changes save to this profile immediately.")}
                </span>
                <span className="factory-sheet__spacer" />
                {effectiveAutopilotSnapshot ? (
                  <button
                    type="button"
                    className="button button--ghost factory-btn--sm"
                    onClick={() => {
                      const exported = formatFactoryProjectMarkdownExport(
                        effectiveAutopilotSnapshot,
                        workflowLibrary
                          ? { projectKey: effectiveAutopilotProject.key, library: workflowLibrary,
                              localOnly: effectiveAutopilotProject.isGitRepository && !effectiveAutopilotProject.origin }
                          : undefined,
                      );
                      void copyText(exported).then(
                        () => showToast(`Copied .pwragent/FACTORY.md for ${effectiveAutopilotProject.label}`),
                        () => undefined,
                      );
                    }}
                  >
                    Export .pwragent/FACTORY.md…
                  </button>
                ) : null}
              </>
            )}
          >
            <FactoryLocalAutopilotPanel
              projects={props.projects}
              selectedProject={effectiveAutopilotProject}
              onLaunchSetup={api?.factoryProjectSetup ? () => openLaunchSetup(effectiveAutopilotProject.key) : undefined}
              initialSection={initialPolicySection}
              selectedPrNumber={activeDrawerItem?.projectKey === effectiveAutopilotProject.key
                ? activeDrawerItem.row.pr?.number
                : undefined}
              snapshot={effectiveAutopilotSnapshot}
              policyReadPending={Boolean(props.autopilot && !effectiveAutopilotSnapshot
                && !readHealth.sourcesById["policy:" + effectiveAutopilotProject.key])}
              ownerUnavailable={ownership.holder?.deviceName}
              busy={autopilotBusy || federationPolicyBusy}
              error={autopilotError}
              localMachineLabel={federationTodos.localMachineLabel}
              backendOptions={autopilotBackendOptions}
              workflowLibrary={workflowLibrary}
              onSaveWorkflowLibrary={handleSaveWorkflowLibrary}
              projectSkills={skillsByProject[effectiveAutopilotProject.key] ?? []}
              configuredHarnesses={configuredHarnesses}
              federationPolicySummary={effectiveAutopilotRepoKey
                ? federationPoliciesByRepo[effectiveAutopilotRepoKey]
                : undefined}
              federationPolicyBusy={federationPolicyBusy}
              desktopApi={api}
              deliveryLoopSnapshot={
                deliveryLoopState.snapshotsByProject[effectiveAutopilotProject.key]?.projectKey === effectiveAutopilotProject.key
                  ? deliveryLoopState.snapshotsByProject[effectiveAutopilotProject.key]
                  : undefined
              }
              onSetPeerAutopilotMode={handleSetPeerAutopilotMode}
              onSetRefineryHost={handleSetRefineryHost}
              onReconnectPeer={() => {
                handleRefresh();
                showToast("Reconnecting peer…");
              }}
              onDeliveryLoopCommand={props.deliveryLoop ? deliveryLoopState.runCommandResult : undefined}
              onSelectProject={(nextKey) => {
                setAutopilotSelectedKey(nextKey);
                setAutopilotSavedLabel(undefined);
                setAutopilotError(undefined);
              }}
              onUpdateLocalPolicy={handleUpdateLocalPolicy}
              onOpenBacklog={() => {
                props.closeOverlay();
                handleSelectHomeView("backlog");
              }}
            />
          </FactorySlideover>
        ) : null}

        {props.overlay === "machines" && api?.factoryFleet ? (
          <FactoryMachinesPanel
            send={api.factoryFleet}
            projects={fleetProjects}
            initialRepositoryKey={primaryRepoKey}
            confirmLeave={props.confirmLeave}
            onClose={props.closeOverlay}
            onChangeCoordinator={(projectKey) => {
              setInitialPolicySection("mode");
              props.openPolicyOverlay(projectKey);
            }}
          />
        ) : null}

        {props.overlay === "prepare" && props.submit && primaryProject ? (
          <FactoryModalSheet
            title={actionablePrepareCount > 0 ? `Fix & review ${actionablePrepareCount} unstarted` : "Fix & review pull requests"}
            titleId="factory-prepare-title"
            testId="factory-prepare-sheet"
            hint="Each action is pinned to its current head"
            onClose={props.closeOverlay}
          >
            <FactoryPreparation
              key={activeScope}
              items={unstartedPrepareItems}
              submit={props.submit}
              startReview={api?.startReview}
              backendCatalogs={backendCatalogs}
              starter={canStart && api ? () => factoryTaskStarter(api, primaryProject) : undefined}
              openThread={props.openThread}
              onOpenDecisions={() => {
                props.closeOverlay();
                handleSelectHomeView("backlog");
              }}
            />
          </FactoryModalSheet>
        ) : null}

        {props.overlay === "keys" ? <FactoryShortcutsSheet onClose={props.closeOverlay} /> : null}

        {props.overlay === "remotePrs" ? (
          <FactoryRemotePrsSheet
            projects={remotePrProjects}
            initialProjectKey={activeScope === "all" ? remotePrProjects.find((p) => p.remote.length > 0)?.key : activeScope}
            search={searchRemotePrs}
            onImport={props.autopilot ? handleImportRemotePrs : undefined}
            onChangePrImport={props.autopilot ? handleSetPrImport : undefined}
            policyBusy={autopilotBusy}
            onClose={props.closeOverlay}
          />
        ) : null}

        {revertModalTarget ? (
          <FactoryRevertPrModal
            item={revertModalTarget.item}
            mergeCommitSha={revertModalTarget.mergeCommitSha}
            project={projectByKey.get(revertModalTarget.item.projectKey)}
            api={api ?? undefined}
            existingRevertThreadRef={mergedRuntimeById[revertModalTarget.item.id]?.revertThreadRef}
            onStarted={(threadRef) => {
              patchRuntime(revertModalTarget.item.id, { revertThreadRef: threadRef });
              showToast(`Started revert PR for #${revertModalTarget.item.row.pr?.number ?? ""}`);
            }}
            onOpenThread={(ref) => void props.openThread(ref)}
            onOpenBriefFallback={(initialText) => {
              openBriefForProject(revertModalTarget.item.projectKey, initialText);
            }}
            onClose={() => setRevertModalTarget(null)}
          />
        ) : null}

        {toast ? <div className="factory-toast" role="status">{toast}</div> : null}
      </div>
    </FactoryPrStatusStoreContext.Provider>
  );
}

function moveBoardFocus(event: KeyboardEvent<HTMLElement>, viewMode: FactoryViewMode) {
  const isHorizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  const isVertical = event.key === "ArrowUp" || event.key === "ArrowDown";
  const isEdge = event.key === "Home" || event.key === "End";
  if (!isVertical && !isEdge && !(viewMode === "kanban" && isHorizontal)) return;

  const targets = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-row-key]"));
  const current = targets.findIndex((target) => target === event.target);
  if (current === -1) return;

  if (isEdge || viewMode === "timeline") {
    const next = event.key === "Home" ? 0 : event.key === "End" ? targets.length - 1
      : Math.max(0, Math.min(targets.length - 1, current + (event.key === "ArrowUp" ? -1 : 1)));
    event.preventDefault();
    targets[next]?.focus();
    return;
  }

  const currentButton = targets[current]!;
  const columns = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-kanban-column]"))
    .map((column) => Array.from(column.querySelectorAll<HTMLButtonElement>("[data-row-key]")))
    .filter((buttons) => buttons.length > 0);
  const colIndex = columns.findIndex((buttons) => buttons.includes(currentButton));
  if (colIndex === -1) return;
  const colButtons = columns[colIndex]!;
  const rowIndex = colButtons.indexOf(currentButton);

  if (isVertical) {
    const nextRow = Math.max(0, Math.min(colButtons.length - 1, rowIndex + (event.key === "ArrowUp" ? -1 : 1)));
    event.preventDefault();
    colButtons[nextRow]?.focus();
    return;
  }

  const nextColIndex = Math.max(0, Math.min(columns.length - 1, colIndex + (event.key === "ArrowLeft" ? -1 : 1)));
  if (nextColIndex === colIndex) return;
  const targetCol = columns[nextColIndex]!;
  const targetButton = targetCol[Math.min(rowIndex, targetCol.length - 1)];
  event.preventDefault();
  targetButton?.focus();
}

function FactoryAcceptedActionReceiptView(props: {
  drawerRef?: RefObject<HTMLElement | null>;
  receipt: FactoryAcceptedActionReceipt;
  resolution?: FactoryAcceptedActionResolution;
  onOpenThread: (threadRef: string) => void;
  onViewInBoard?: () => void;
  onRefresh: () => void;
  onDismiss: () => void;
}) {
  const { drawerRef, receipt, resolution, onOpenThread, onViewInBoard, onRefresh, onDismiss } = props;
  const isOpenPr = receipt.kind === "open_pr";
  const heading = isOpenPr && receipt.prNumber !== undefined
    ? `PR #${receipt.prNumber} · ${receipt.sourceTitle}`
    : receipt.sourceTitle;
  const detail = isOpenPr
    ? (resolution?.status === "materialized_in_board"
      ? "Pull request is now tracked on the Board while checks and review run in the background."
      : "Accepted by Factory. Waiting for the refreshed pull request projection to materialize.")
    : (receipt.mergedPrNumber !== undefined
      ? `Started the next chunk after PR #${receipt.mergedPrNumber}${receipt.waveCount ? ` (wave ${receipt.waveCount})` : ""}. Waiting for the refreshed thread state.`
      : "Started the next chunk in the owning thread. Waiting for the refreshed thread state.");

  return (
    <section
      ref={drawerRef}
      className="factory-drawer"
      aria-label={isOpenPr ? "Pull request opened" : "Next chunk started"}
      data-testid="factory-accepted-action-receipt"
    >
      <div className="factory-drawer-v3__scroll">
        <div className="factory-action-receipt">
          <div className="factory-action-receipt__eyebrow">
            <span className="factory-reason-pill" data-reason="ready">
              {isOpenPr ? "PR opened" : "Next chunk started"}
            </span>
            <span className="factory-action-receipt__meta">
              {receipt.projectLabel}
              {receipt.hostLabel ? ` · ${receipt.hostLabel}` : ""}
              {receipt.branch ? ` · ${receipt.branch}` : ""}
            </span>
          </div>
          <h2 className="factory-action-receipt__title">{heading}</h2>
          <p className="factory-action-receipt__detail">{detail}</p>
          <div className="factory-action-receipt__actions">
            {receipt.prUrl ? (
              <button
                type="button"
                className="button button--primary factory-btn--sm"
                onClick={() => openExternalUrl(receipt.prUrl!)}
              >
                {receipt.prNumber !== undefined ? `Open PR #${receipt.prNumber} on GitHub` : "Open PR on GitHub"}
              </button>
            ) : null}
            {onViewInBoard ? (
              <button
                type="button"
                className="button button--secondary factory-btn--sm"
                onClick={onViewInBoard}
              >
                View in Board
              </button>
            ) : null}
            <button
              type="button"
              className={receipt.prUrl ? "button button--secondary factory-btn--sm" : "button button--primary factory-btn--sm"}
              onClick={() => onOpenThread(receipt.threadRef)}
            >
              Open thread
            </button>
            <button
              type="button"
              className="button button--ghost factory-btn--sm"
              onClick={onRefresh}
            >
              Refresh
            </button>
            <button
              type="button"
              className="button button--ghost factory-btn--sm"
              onClick={onDismiss}
            >
              Dismiss
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
