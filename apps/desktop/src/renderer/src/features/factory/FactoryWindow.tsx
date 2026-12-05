import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FactoryReviewCoverageUpdatedNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryAutopilotCommand, FactoryAutopilotMode, FactoryAutopilotProjectSnapshot, FactoryAutopilotSyncPrInput, FactoryWalkthroughQueueId, FactoryWalkthroughReviewTiming } from "@pwragent/shared/factory-autopilot";
import type { FactoryDeliveryLoopCommand, FactoryDeliveryLoopSnapshot } from "@pwragent/shared/factory-delivery-loop";
import {
  FACTORY_WALKTHROUGH_QUEUES,
  FACTORY_WALKTHROUGH_QUEUE_META,
  partitionWalkthroughQueues,
} from "@pwragent/shared/factory-walkthrough";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryUiCommand, FactoryUiCommandResult } from "@pwragent/shared/contracts/factory-tools";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import type {
  FactoryBranchSelection, FactoryProjectOption, FactoryProjectProjection, FactoryProjectReadRequest,
  FactoryEvidenceSnapshot,
} from "@pwragent/shared/factory-projection";
import { setConfiguredWorktreeFolder } from "@pwragent/shared/worktree-paths";
import type { NativeVoiceApi } from "../../../../shared/native-voice";
import { SignalCount } from "../../components/SignalCount";
import { useDesktopApi } from "../../lib/desktop-api";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { BrandLockup } from "../chrome/BrandLockup";
import {
  DirectorVoiceButton,
  DirectorVoicePanel,
  useDirectorVoiceShortcut,
  useOperatorFocusPublisher,
} from "../native-voice/DirectorVoice";
import { isNativeVoiceApi } from "../native-voice/NativeVoice";
import {
  buildFactoryFocusSnapshot,
  resolveFactoryMode,
  runFactoryUiCommand,
  type FactoryUiCommandContext,
} from "./factory-voice-focus";
import { FactoryDecisionInbox } from "./FactoryDecisionInbox";
import { FactoryDecisionDrawer } from "./FactoryDecisionDrawer";
import { formatFullTimestamp, formatRelativeTime } from "../navigation/thread-time";
import { factoryTaskStarter } from "./factory-start-task";
import { onFactoryHandoffsChanged, readFactoryHandoffs } from "./factory-handoffs";
import { formatBacklogBriefDraft } from "./factory-federation-todos";
import { FactoryProjectBrief } from "./FactoryProjectBrief";
import { FactoryPreparation, boardPreparationItems } from "./FactoryPreparation";
import type { SubmitPreparation } from "./prepare-for-merge";
import { FactoryPolicyPanel } from "./FactoryPolicyPanel";
import {
  useUnsavedSettingsGuard,
  type ConfirmSettingsLeave,
} from "../settings/UnsavedSettingsChanges";
import { FactoryDeliveryLoopPanel, useFactoryDeliveryLoop, type FactorySurfaceMode } from "./FactoryDeliveryLoopPanel";
import { FactoryWalkthroughPanel } from "./FactoryWalkthroughPanel";
import { FactoryBranchForm, FactoryProjectBar, type AddProjectState, type FactoryScope } from "./FactoryProjectForm";
import { FactoryKanbanView } from "./FactoryKanbanView";
import { FactoryTimelineView } from "./FactoryTimelineView";
import { FactoryTrackView } from "./FactoryTrackView";
import { readFactoryRecents, recordFactoryRecent } from "./factory-recents";
import {
  FACTORY_LANES,
  factoryRows,
  factoryTrack,
  rowToWalkthroughCandidate,
  type FactoryLane,
  type FactoryRow,
} from "./factory-board";
import {
  readFactoryViewPreferences,
  writeFactoryViewPreferences,
  type FactoryViewMode,
} from "./factory-view-preferences";
import { factoryPrSummaries, factoryPrSummary } from "./factory-pr-summary";
import { FactoryPrChip, FactoryPrSummariesContext, isFactoryCardControlClick } from "./FactoryPrChip";
import { useFactoryBackendCatalogs } from "./useFactoryBackendCatalogs";
import { useFactoryFederationTodos } from "./useFactoryFederationTodos";
import { useFactoryReads } from "./useFactoryReads";
import "./factory.css";

const MODE_LABELS: Record<FactoryAutopilotMode, string> = {
  off: "Off",
  observe: "Observe",
  semi_auto: "Semi-auto",
  enforce: "Enforce",
};

export function FactoryWindow() {
  const api = useDesktopApi();
  const list = api?.listFactoryProjects;
  const [projects, setProjects] = useState<FactoryProjectOption[]>();
  const registeredProjects = useMemo(() => projects?.filter((row) => !row.requiresRegistration) ?? [], [projects]);
  const [listError, setListError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [listing, setListing] = useState(true);
  const [titlebarSnapshot, setTitlebarSnapshot] = useState<FactoryAutopilotProjectSnapshot>();
  const [showPolicy, setShowPolicy] = useState(false);
  const [showDeliveryLoop, setShowDeliveryLoop] = useState(false);
  const [factoryFocus, setFactoryFocus] = useState<OperatorFocusSnapshot>(() => ({
    view: "factory",
    factory: { mode: "board" },
  }));

  const nonNullApi = api ?? undefined;
  const directorVoiceApi = isNativeVoiceApi(nonNullApi) && nonNullApi.openVoiceManager
    ? nonNullApi
    : undefined;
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

  // Subscribe at FactoryWindow root so cold-open focus_factory_item commands arriving
  // while listFactoryProjects() is still in flight are queued rather than dropped.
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
    setFactoryFocus({ view: "factory", factory: { mode: showPolicy ? "policy" : "board" } });
  }, [projects?.length, showPolicy]);

  useEffect(() => {
    let active = true;
    if (list) void list().then(
      (result) => {
        if (!active) return;
        setProjects(result);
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
  // A project registered in the main window appears when Factory is next
  // focused, without a button for it.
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

  const mode = titlebarSnapshot?.policy.autopilot.mode;
  const unsaved = useUnsavedSettingsGuard();

  return unsaved.provide(
    <main className="document-window factory-window" aria-label="Factory">
      <header className="activity-titlebar">
        <BrandLockup variant="activity-titlebar" />
        <div className="activity-titlebar__breadcrumb">
          <span className="activity-titlebar__eyebrow">Factory</span>
          {showPolicy ? (
            <>
              <span aria-hidden="true" className="activity-titlebar__separator">›</span>
              <span className="activity-titlebar__current">Policy &amp; observe</span>
            </>
          ) : showDeliveryLoop ? (
            <>
              <span aria-hidden="true" className="activity-titlebar__separator">›</span>
              <span className="activity-titlebar__current">Delivery loop</span>
            </>
          ) : null}
        </div>
        <div className="activity-titlebar__spacer" />
        {titlebarSnapshot && mode ? (
          <div className="factory-titlebar-status">
            <span className="factory-titlebar-spend">
              Today ${titlebarSnapshot.todaySpendUsd.toFixed(2)} of ${titlebarSnapshot.dailySpendCapUsd.toFixed(0)}
            </span>
            <button
              type="button"
              className="factory-mode-pill"
              data-mode={mode}
              aria-pressed={showPolicy}
              onClick={() => {
                if (showPolicy) {
                  unsaved.confirmLeave(() => {
                    setShowDeliveryLoop(false);
                    setShowPolicy(false);
                  });
                } else {
                  setShowDeliveryLoop(false);
                  setShowPolicy(true);
                }
              }}
            >
              <span className="factory-mode-dot" aria-hidden="true" />
              Autopilot · {MODE_LABELS[mode]}
            </button>
          </div>
        ) : null}
        {directorVoiceApi ? <DirectorVoiceButton api={directorVoiceApi} /> : null}
      </header>
      {!list || !api?.readFactoryProject || !api.openFactoryThread ? (
        <p className="factory-initial" role="status">Factory is unavailable in this window.</p>
      ) : projects?.length ? (
        <FactoryBoard
          projects={registeredProjects}
          pickerProjects={projects}
          read={api.readFactoryProject}
          submit={api.submitThreadReply}
          autopilot={api.factoryAutopilot}
          deliveryLoop={api.factoryDeliveryLoop}
          openThread={api.openFactoryThread}
          listError={listError}
          adding={adding}
          added={added}
          showPolicy={showPolicy}
          showDeliveryLoop={showDeliveryLoop}
          confirmLeave={unsaved.confirmLeave}
          onTogglePolicy={(show) => {
            if (show) {
              setShowDeliveryLoop(false);
              setShowPolicy(true);
            } else {
              unsaved.confirmLeave(() => setShowPolicy(false));
            }
          }}
          onToggleDeliveryLoop={(show) => {
            if (show) {
              unsaved.confirmLeave(() => {
                setShowPolicy(false);
                setShowDeliveryLoop(true);
              });
            } else {
              setShowDeliveryLoop(false);
            }
          }}
          onAutopilotSnapshot={setTitlebarSnapshot}
          onFactoryFocusChange={setFactoryFocus}
          onRegisterCommandRunner={registerBoardCommandRunner}
        />
      ) : projects || listError ? (
        <FirstRun listError={listError} listing={listing} adding={adding} onRetry={refreshProjects} />
      ) : (
        <p className="factory-initial" role="status">Loading registered projects…</p>
      )}
      {unsaved.dialog}
      {directorVoiceApi ? (
        <DirectorVoicePanel
          api={directorVoiceApi}
          desktopApi={api ?? undefined}
          factoryFocus={factoryFocus.factory}
          onOpenThread={(threadId) => {
            void api?.openFactoryThread?.(buildThreadUrl({ backend: "codex", threadId }));
          }}
        />
      ) : null}
    </main>,
  );
}

/** Registers a folder through the composer's dialog. The main process validates it. */
function useAddProject(onAdded: (key: string) => void): AddProjectState | undefined {
  const api = useDesktopApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pick = api?.pickDirectoryFromDisk;
  const register = api?.registerDirectoryFromDisk;
  const addPath = useCallback((folder?: string) => {
    if (!pick || !register) return;
    setBusy(true);
    setError(undefined);
    void (async () => {
      try {
        const picked = folder ? { canceled: false as const, path: folder } : await pick();
        if (picked.canceled) return;
        const result = await register({ path: picked.path });
        if (result.ok) onAdded(result.directoryKey);
        else setError(result.message);
      } catch {
        setError("Could not add that folder.");
      } finally {
        setBusy(false);
      }
    })();
  }, [onAdded, pick, register]);
  return pick && register ? { add: () => addPath(), addPath, busy, error } : undefined;
}

function FirstRun(props: { listError: boolean; listing: boolean; adding?: AddProjectState; onRetry: () => void }) {
  return (
    <div className="factory-initial factory-first-run">
      <h1>Watch every change on its way to main</h1>
      {props.listError ? <p role="alert">Could not load registered projects.</p> : null}
      <ol className="factory-steps">
        <li><span><strong>Add a project.</strong> Choose a Git checkout whose origin is on GitHub.</span></li>
        <li><span><strong>Factory reads its open pull requests.</strong> Checks, reviews, and Autopilot sort each one into Needs you, Agents working, Waiting or Intake.</span></li>
        <li><span><strong>Open a row</strong> to see its run timeline, what blocks it, its landing risk and the evidence at its current head.</span></li>
      </ol>
      <div className="factory-actions">
        {props.adding ? (
          <button className="button button--primary" type="button" onClick={props.adding.add} disabled={props.adding.busy}>
            {props.adding.busy ? "Adding…" : "Add a project…"}
          </button>
        ) : null}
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

const FILTERS = ["All", ...FACTORY_LANES] as const;
const EMPTY_PROJECT_ROWS: readonly FactoryRow[] = [];
const INVENTORY_RETURN_REFRESH_MS = 15 * 60_000;
export const REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS = 150;

function shouldRefreshOnReturn(lastVisit: number | undefined): boolean {
  return lastVisit !== undefined && Date.now() - lastVisit >= INVENTORY_RETURN_REFRESH_MS;
}

function useFactoryReviewCoverageRefresh(params: {
  onAgentEvent?: (listener: (event: AgentEvent) => void) => () => void;
  scope?: FactoryScope;
  online: boolean;
  pending: boolean;
  isBusy: () => boolean;
  currentInventoryReadSeq: () => number;
  lastSucceededInventorySeq: () => number;
  readScope: (
    scope: FactoryScope,
    candidate?: FactoryBranchSelection,
    options?: boolean | { refresh?: boolean; waitForReviewCoverage?: boolean },
  ) => Promise<void>;
}) {
  const {
    onAgentEvent, scope, online, pending, isBusy, currentInventoryReadSeq, lastSucceededInventorySeq, readScope,
  } = params;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const readScopeRef = useRef(readScope);
  readScopeRef.current = readScope;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const isBusyRef = useRef(isBusy);
  isBusyRef.current = isBusy;
  const currentSeqRef = useRef(currentInventoryReadSeq);
  currentSeqRef.current = currentInventoryReadSeq;
  const succeededSeqRef = useRef(lastSucceededInventorySeq);
  succeededSeqRef.current = lastSucceededInventorySeq;
  const onlineRef = useRef(online);
  onlineRef.current = online;
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const queuedRefreshRef = useRef<{ projectKey: string; noticeSeq: number } | undefined>(undefined);
  const scopeProjectKey = scope?.projectKey;
  const scopeRepository = scope?.repository;

  useEffect(() => {
    if (!onAgentEvent || !scopeProjectKey || !scopeRepository) {
      queuedRefreshRef.current = undefined;
      return undefined;
    }
    const unsubscribe = onAgentEvent((event) => {
      if (event.federationTarget?.scope === "remote") return;
      if (event.notification.method !== "factory/reviewCoverage/updated") return;
      const notification = event.notification as FactoryReviewCoverageUpdatedNotification;
      if (notification.params.projectKey !== scopeProjectKey) return;
      const noticeSeq = currentSeqRef.current();
      if (queuedRefreshRef.current?.projectKey === scopeProjectKey) {
        queuedRefreshRef.current = { projectKey: scopeProjectKey, noticeSeq };
      }
      if (timerRef.current !== undefined) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = undefined;
        const currentScope = scopeRef.current;
        if (!currentScope || currentScope.projectKey !== scopeProjectKey) return;
        // Skip if a newer inventory read started after this notification already succeeded.
        if (succeededSeqRef.current() > noticeSeq) return;
        if (!onlineRef.current || pendingRef.current || isBusyRef.current()) {
          queuedRefreshRef.current = { projectKey: scopeProjectKey, noticeSeq };
          return;
        }
        queuedRefreshRef.current = undefined;
        void readScopeRef.current(currentScope, undefined, { waitForReviewCoverage: false });
      }, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS);
    });
    return () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
      queuedRefreshRef.current = undefined;
      unsubscribe();
    };
  }, [onAgentEvent, scopeProjectKey, scopeRepository]);

  useEffect(() => {
    if (pending || isBusy() || !online || !scope) return;
    const queued = queuedRefreshRef.current;
    if (!queued || queued.projectKey !== scope.projectKey) return;
    queuedRefreshRef.current = undefined;
    if (lastSucceededInventorySeq() > queued.noticeSeq) return;
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
    void readScope(scope, undefined, { waitForReviewCoverage: false });
  }, [isBusy, lastSucceededInventorySeq, online, pending, readScope, scope]);
}
type Filter = (typeof FILTERS)[number];

type Selection = { key: string; number?: number; repositoryId?: string };

function FactoryBoard(props: {
  projects: FactoryProjectOption[];
  pickerProjects: FactoryProjectOption[];
  read: (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
  submit?: SubmitPreparation;
  autopilot?: (request: FactoryAutopilotCommand) => Promise<unknown>;
  deliveryLoop?: (request: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopSnapshot>;
  openThread: (reference: string) => Promise<void>;
  listError: boolean;
  adding?: AddProjectState;
  /** Each successful pick has its own identity, even when two pins resolve to the same checkout. */
  added?: { key: string };
  showPolicy: boolean;
  showDeliveryLoop: boolean;
  confirmLeave?: ConfirmSettingsLeave;
  onTogglePolicy: (show: boolean) => void;
  onToggleDeliveryLoop: (show: boolean) => void;
  onAutopilotSnapshot: (snapshot: FactoryAutopilotProjectSnapshot | undefined) => void;
  onFactoryFocusChange: (snapshot: OperatorFocusSnapshot) => void;
  onRegisterCommandRunner: (runner: ((command: FactoryUiCommand) => Promise<FactoryUiCommandResult>) | null) => void;
}) {
  const api = useDesktopApi();
  const reads = useFactoryReads(props.read);
  const { currentInventoryReadSeq, error, isBusy, lastSucceededInventorySeq, pending, readPr, readScope } = reads;
  const [recents, setRecents] = useState(readFactoryRecents);
  // Opens on the project last read here, so the board is never a blank form.
  const [selectedKey, setSelectedKey] = useState(() => props.projects.find((project) => project.key === props.added?.key)?.key
    ?? [...recents].sort((left, right) => right[1] - left[1])
      .map(([key]) => props.projects.find((project) => project.key === key && project.origin))
      .find(Boolean)?.key);
  const [task, setTask] = useState<"prepare" | "decisions" | "brief">();
  const [filter, setFilter] = useState<Filter>("All");
  const [viewMode, setViewMode] = useState<FactoryViewMode>(() => readFactoryViewPreferences().viewMode);
  const [autopilotSnapshot, setAutopilotSnapshot] = useState<FactoryAutopilotProjectSnapshot>();
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [autopilotError, setAutopilotError] = useState<string>();
  const [autopilotNotice, setAutopilotNotice] = useState<string>();
  const [autopilotRefreshNonce, setAutopilotRefreshNonce] = useState(0);
  const [walkthroughQueue, setWalkthroughQueue] = useState<FactoryWalkthroughQueueId>();
  const [passedKeys, setPassedKeys] = useState<Set<string>>(() => new Set());
  const [selectedTodoId, setSelectedTodoId] = useState<string>();
  const [handoffs, setHandoffs] = useState(readFactoryHandoffs);
  const [briefDraft, setBriefDraft] = useState<{ text: string; nonce: number }>();
  const project = props.projects.find((candidate) => candidate.key === selectedKey);
  const projectKey = project?.key;
  if (selectedKey !== undefined && !project) setSelectedKey(undefined);
  const activeProjectKeyRef = useRef(projectKey);
  activeProjectKeyRef.current = projectKey;
  const scope = useMemo(() => project?.origin ? { projectKey: project.key, repository: project.origin.repository } : undefined, [project]);
  const label = props.projects.find((candidate) => candidate.key === reads.board?.scope.projectKey)?.label;
  const board = label === undefined ? undefined : reads.board;
  const [online, setOnline] = useState(() => navigator.onLine);
  const [selection, setSelection] = useState<Selection>();
  const drawerRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const queueRef = useRef<HTMLElement>(null);
  const restore = useRef<Selection | undefined>(undefined);
  const attempted = useRef<Selection | undefined>(undefined);
  const opened = useRef(false);
  const lostFocusAt = useRef<number | undefined>(undefined);
  const syncedInventoryAt = useRef<string | undefined>(undefined);

  const { autopilot, onAutopilotSnapshot } = props;
  const projectOriginRepo = project?.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined;

  const matchedAutopilotSnapshot = autopilotSnapshot && projectKey && autopilotSnapshot.projectKey === projectKey
    ? autopilotSnapshot
    : undefined;
  const deliveryLoopState = useFactoryDeliveryLoop({
    command: props.deliveryLoop,
    projectKey,
    linearTeamKey: matchedAutopilotSnapshot?.policy.intake.linearTeam,
    refreshNonce: autopilotRefreshNonce,
  });
  const linearConnected = Boolean(
    matchedAutopilotSnapshot?.policy.intake.linearTeam
    || deliveryLoopState.snapshot?.linearConnected
    || deliveryLoopState.snapshot?.config.linearTeamKey,
  );
  const activeSurface: FactorySurfaceMode = props.showDeliveryLoop
    ? "delivery_loop"
    : props.showPolicy
      ? "policy"
      : "board";
  const [autopilotSettledKey, setAutopilotSettledKey] = useState<string>();
  const { onTogglePolicy: togglePolicy, onToggleDeliveryLoop: toggleDeliveryLoop } = props;
  const selectSurface = useCallback((next: FactorySurfaceMode) => {
    if (next === "policy") {
      togglePolicy(true);
    } else if (next === "delivery_loop") {
      toggleDeliveryLoop(true);
    } else {
      togglePolicy(false);
      toggleDeliveryLoop(false);
    }
  }, [toggleDeliveryLoop, togglePolicy]);

  useEffect(() => {
    if (!props.showDeliveryLoop) return;
    if (!projectKey) {
      toggleDeliveryLoop(false);
      return;
    }
    const deliverySettled = deliveryLoopState.snapshot?.projectKey === projectKey;
    const autopilotSettled = !autopilot || autopilotSettledKey === projectKey;
    if (deliverySettled && autopilotSettled && !linearConnected) {
      toggleDeliveryLoop(false);
    }
  }, [
    autopilot,
    autopilotSettledKey,
    deliveryLoopState.snapshot?.projectKey,
    linearConnected,
    projectKey,
    props.showDeliveryLoop,
    toggleDeliveryLoop,
  ]);

  useEffect(() => {
    onAutopilotSnapshot(matchedAutopilotSnapshot);
  }, [matchedAutopilotSnapshot, onAutopilotSnapshot]);

  // Load read-only Autopilot policy & runs when a project is selected or refreshed.
  useEffect(() => {
    if (!autopilot || !projectKey) {
      setAutopilotSnapshot(undefined);
      setAutopilotSettledKey(undefined);
      return;
    }
    let active = true;
    const requestedKey = projectKey;
    void autopilot({
      action: "snapshot",
      projectKey: requestedKey,
      repository: projectOriginRepo,
    }).then(
      (result) => {
        if (!active || activeProjectKeyRef.current !== requestedKey) return;
        setAutopilotSnapshot(result as FactoryAutopilotProjectSnapshot);
        setAutopilotSettledKey(requestedKey);
        setAutopilotError(undefined);
      },
      () => {
        if (!active || activeProjectKeyRef.current !== requestedKey) return;
        setAutopilotSnapshot(undefined);
        setAutopilotSettledKey(requestedKey);
      },
    );
    return () => { active = false; };
  }, [autopilot, projectKey, projectOriginRepo, autopilotRefreshNonce]);

  // Attach/update runs for PRs already read in board inventory (zero extra GitHub GraphQL queries).
  const inventory = board?.inventory;
  useEffect(() => {
    if (!autopilot || !inventory || !inventory.repository.id || !projectKey || inventory.projectKey !== projectKey) return;
    const syncKey = `${inventory.projectKey}:${inventory.repository.id}:${inventory.authority.observedAt}:${inventory.pullRequests.length}:${autopilotRefreshNonce}`;
    if (syncedInventoryAt.current === syncKey) return;
    syncedInventoryAt.current = syncKey;
    let active = true;
    const requestedKey = projectKey;
    const pullRequests: FactoryAutopilotSyncPrInput[] = inventory.pullRequests
      .filter((pr) => pr.firstParty)
      .map((pr) => ({
        prNumber: pr.number,
        title: pr.title,
        url: pr.url,
        headOid: pr.revision?.headOid,
        baseOid: pr.revision?.baseOid,
        draft: pr.draft,
        firstParty: pr.firstParty,
        lifecycle: pr.lifecycle,
        checksState: pr.activity?.checks,
        reviewDecision: pr.activity?.review,
      }));
    void autopilot({
      action: "sync_inventory",
      projectKey: requestedKey,
      repository: `${inventory.repository.owner}/${inventory.repository.name}`,
      repositoryId: inventory.repository.id,
      pullRequests,
    }).then(
      (result) => {
        if (!active || activeProjectKeyRef.current !== requestedKey) return;
        setAutopilotSnapshot(result as FactoryAutopilotProjectSnapshot);
        setAutopilotError(undefined);
      },
      () => {
        // Allow retry on next refresh if the profile was handing off lease or transiently failed.
        if (syncedInventoryAt.current === syncKey) {
          syncedInventoryAt.current = undefined;
        }
      },
    );
    return () => { active = false; };
  }, [autopilot, inventory, projectKey, autopilotRefreshNonce]);

  useEffect(() => {
    // Offline, wait: the read starts when the network returns, as a choice would.
    if (opened.current || !scope || !online) return;
    opened.current = true;
    void readScope(scope, undefined, shouldRefreshOnReturn(recents.get(scope.projectKey)));
    setRecents(recordFactoryRecent(scope.projectKey));
  }, [online, readScope, scope, recents]);
  const handled = useRef(projectKey === props.added?.key ? props.added : undefined);
  useEffect(() => {
    if (!props.added || handled.current === props.added) return;
    const next = props.projects.find((project) => project.key === props.added?.key);
    if (!next) return;
    handled.current = props.added;
    selectProject(next);
  });
  useEffect(() => {
    const change = () => setOnline(navigator.onLine);
    window.addEventListener("online", change);
    window.addEventListener("offline", change);
    return () => {
      window.removeEventListener("online", change);
      window.removeEventListener("offline", change);
    };
  }, []);
  useEffect(() => {
    if (!scope || !online || !board?.inventory || board.scope.projectKey !== scope.projectKey) return;
    const blur = () => { lostFocusAt.current = Date.now(); };
    const reread = () => {
      const awaySince = lostFocusAt.current;
      lostFocusAt.current = undefined;
      const refresh = shouldRefreshOnReturn(awaySince);
      void readScope(scope, undefined, refresh);
    };
    window.addEventListener("blur", blur);
    window.addEventListener("focus", reread);
    return () => {
      window.removeEventListener("focus", reread);
      window.removeEventListener("blur", blur);
    };
  }, [board, online, readScope, scope]);

  useFactoryReviewCoverageRefresh({
    onAgentEvent: api?.onAgentEvent,
    scope,
    online,
    pending,
    isBusy,
    currentInventoryReadSeq,
    lastSucceededInventorySeq,
    readScope,
  });

  useEffect(() => onFactoryHandoffsChanged(() => setHandoffs(readFactoryHandoffs())), []);

  const readSettings = api?.readSettings;
  const onSettingsRuntimeChanged = api?.onSettingsRuntimeChanged;
  const [worktreeFolderRevision, setWorktreeFolderRevision] = useState(0);

  useEffect(() => {
    if (!readSettings) return undefined;
    let active = true;
    const syncWorktreeFolder = () => {
      void readSettings({}).then((response) => {
        if (!active) return;
        setConfiguredWorktreeFolder(response.snapshot?.worktrees?.baseDirectory);
        setWorktreeFolderRevision((value) => value + 1);
      }, () => {});
    };
    syncWorktreeFolder();
    const dispose = onSettingsRuntimeChanged?.(syncWorktreeFolder);
    if (!dispose) window.addEventListener("focus", syncWorktreeFolder);
    return () => {
      active = false;
      dispose?.();
      if (!dispose) window.removeEventListener("focus", syncWorktreeFolder);
    };
  }, [onSettingsRuntimeChanged, readSettings]);

  const runsForProject = useMemo(
    () => (autopilotSnapshot && projectKey && autopilotSnapshot.projectKey === projectKey
      ? autopilotSnapshot.runs
      : []),
    [autopilotSnapshot, projectKey],
  );
  const linkedThreadsByPrUrl = useMemo(
    () => (autopilotSnapshot && projectKey && autopilotSnapshot.projectKey === projectKey
      ? (autopilotSnapshot.linkedThreadsByPrUrl ?? {})
      : {}),
    [autopilotSnapshot, projectKey],
  );
  const rows = useMemo(() => {
    const evidence = new Map<number, FactoryEvidenceSnapshot>();
    for (const [number, info] of board?.details ?? []) {
      if (info.evidence) evidence.set(number, info.evidence);
    }
    return factoryRows(board?.inventory, board?.branch, evidence, runsForProject, linkedThreadsByPrUrl);
  }, [board?.branch, board?.details, board?.inventory, linkedThreadsByPrUrl, runsForProject]);
  const activeProjectRows = board?.scope.projectKey === projectKey ? rows : EMPTY_PROJECT_ROWS;
  // One chip summary per board PR, so every Factory surface shows the same status.
  const prSummaries = useMemo(() => factoryPrSummaries(activeProjectRows), [activeProjectRows]);
  const federationTodos = useFactoryFederationTodos({
    api: api ?? undefined,
    project,
    boardRepositoryKey: board?.scope.projectKey === projectKey ? board?.repository.repositoryKey : undefined,
    handoffs,
    rows: activeProjectRows,
    worktreeFolderRevision,
  });
  const {
    localInstanceId,
    localMachineLabel,
    openDecisionCount,
    preparedPrUrls,
    projectRepositoryKeys,
    sharedTodos,
    startHostOptions,
  } = federationTodos;
  const backendCatalogs = useFactoryBackendCatalogs({
    api: api ?? undefined,
    enabled: Boolean(api?.startReview),
    rows,
    localInstanceId,
  });
  const promoteBacklogToBrief = useCallback((card: ThreadTodo) => {
    setBriefDraft((prev) => ({
      text: formatBacklogBriefDraft(card),
      nonce: (prev?.nonce ?? 0) + 1,
    }));
    setSelection(undefined);
    setWalkthroughQueue(undefined);
    setTask("brief");
  }, []);
  const canStart = Boolean(api?.getNavigationLaunchpadConfig && api.materializeDirectoryLaunchpad);
  const preparationItems = useMemo(() => task === "prepare" ? boardPreparationItems(rows, canStart, projectKey) : [], [rows, task, canStart, projectKey]);
  const walkthroughPartition = useMemo(
    () => partitionWalkthroughQueues(activeProjectRows.map(rowToWalkthroughCandidate), { now: Date.now(), passedKeys }),
    [activeProjectRows, passedKeys],
  );
  const repositoryId = board?.inventory?.repository.id;
  const requestedNumber = selection?.repositoryId === repositoryId ? selection?.number : undefined;
  const selected = selection && activeProjectRows.find((row) => row.key === selection.key
    || (requestedNumber !== undefined && row.pr?.number === requestedNumber));
  useEffect(() => {
    if (!selection || requestedNumber === undefined || !online || pending || isBusy()
      || attempted.current === selection || board?.details.has(requestedNumber)) return;
    // One read at a time. If the operator changed rows during an earlier read,
    // start only the current selection when the owner becomes available.
    attempted.current = selection;
    void readPr(requestedNumber, false);
  }, [board?.details, isBusy, online, pending, readPr, requestedNumber, selection]);
  const prNumber = selected?.pr?.number;
  const detail = prNumber === undefined ? undefined : board?.details.get(prNumber);
  const workItem = selected?.branch?.workItem;
  const trackedPr = !selected?.pr && workItem?.provider === "github" && workItem.kind === "pull_request"
    ? workItem : undefined;
  const trackedDetail = trackedPr && trackedPr.repositoryId === repositoryId
    ? board?.details.get(trackedPr.number) : undefined;
  const activeWalkthroughRow = walkthroughQueue ? walkthroughPartition.queues[walkthroughQueue][0]?.row : undefined;
  const currentMode = resolveFactoryMode({
    showPolicy: props.showPolicy,
    walkthroughActive: Boolean(walkthroughQueue && props.autopilot && projectKey),
    task,
  });
  const currentRepositorySlug = board?.scope.projectKey === projectKey && board?.repository
    ? `${board.repository.owner}/${board.repository.name}`
    : projectOriginRepo;
  const queueRowsForFocus = useMemo(
    () => (currentMode === "walkthrough" && walkthroughQueue
      ? walkthroughPartition.queues[walkthroughQueue].map((item) => item.row)
      : activeProjectRows),
    [activeProjectRows, currentMode, walkthroughPartition, walkthroughQueue],
  );
  const selectedWalkthroughRow = selected && queueRowsForFocus.some((row) => row.key === selected.key)
    ? selected
    : undefined;
  const drawerRow = currentMode === "walkthrough" ? selectedWalkthroughRow : selected;
  const open = Boolean(drawerRow) && !props.showPolicy && !props.showDeliveryLoop;
  const focusedRow = currentMode === "walkthrough"
    ? (selectedWalkthroughRow ?? activeWalkthroughRow)
    : currentMode === "board"
      ? selected
      : undefined;
  const currentFocusSnapshot = useMemo(
    () => buildFactoryFocusSnapshot({
      projectKey,
      repository: currentRepositorySlug,
      mode: currentMode,
      focusedRow,
      focusedTodoId: currentMode === "todos" ? selectedTodoId : undefined,
      queueRows: queueRowsForFocus,
    }),
    [currentMode, currentRepositorySlug, focusedRow, projectKey, queueRowsForFocus, selectedTodoId],
  );
  const { onFactoryFocusChange, onTogglePolicy, projects: projectOptions } = props;
  useEffect(() => {
    onFactoryFocusChange(currentFocusSnapshot);
  }, [currentFocusSnapshot, onFactoryFocusChange]);

  const markPassed = useCallback((rowKey: string) => {
    setPassedKeys((prev) => {
      const next = new Set(prev);
      next.add(rowKey);
      return next;
    });
    setSelection((prev) => (prev?.key === rowKey ? undefined : prev));
  }, []);

  const uiCommandContextRef = useRef<FactoryUiCommandContext>({} as FactoryUiCommandContext);
  uiCommandContextRef.current = {
    projectOptions,
    projectKey,
    currentRepositorySlug,
    currentMode,
    rows: activeProjectRows,
    queueRows: queueRowsForFocus,
    selectedRow: selected,
    focusedRow,
    walkthroughQueue,
    walkthroughPartition,
    selectedTodoId,
    repositoryId,
    selectProject,
    select,
    setSelection,
    setTask,
    setWalkthroughQueue,
    setSelectedTodoId,
    markPassed,
    readPr,
    onTogglePolicy,
    onFactoryFocusChange,
    publishOperatorFocus: api?.publishOperatorFocus,
  };

  const { onRegisterCommandRunner } = props;
  useEffect(() => {
    onRegisterCommandRunner((command) => runFactoryUiCommand(command, uiCommandContextRef.current));
    return () => {
      onRegisterCommandRunner(null);
    };
  }, [onRegisterCommandRunner]);
  const policyMode = matchedAutopilotSnapshot?.policy.autopilot.mode;
  const setupSemiAuto = policyMode === "off" || policyMode === "observe" ? () => props.onTogglePolicy(true) : undefined;
  const taskTabs: { id: NonNullable<typeof task>; label: string; tooltip: string }[] = [];
  if (props.submit && board?.scope.projectKey === projectKey && board?.inventory?.pullRequests.length) {
    taskTabs.push({ id: "prepare", label: "Prepare", tooltip: "Send pull requests to agents to make them merge-ready. You merge." });
  }
  if (api?.listThreadTodos) taskTabs.push({ id: "decisions", label: "To-dos", tooltip: "Project to-dos" });
  if (canStart && props.submit) taskTabs.push({ id: "brief", label: "Brief", tooltip: "Start a project brief" });
  // Beside the drawer, the Kanban board is one column of the drawer's own
  // master-detail pair, so Escape from a card there closes the drawer too.
  const boardRail = open && currentMode === "board" && viewMode === "kanban";
  useDismissableLayer({ open, onDismiss: close, surfaceRef: drawerRef, triggerRef: boardRail ? queueRef : undefined });
  useLayoutEffect(() => {
    if (open) {
      titleRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!restore.current) return;
    const { key, number } = restore.current;
    restore.current = undefined;
    const targets = Array.from(queueRef.current?.querySelectorAll<HTMLButtonElement>("[data-row-key]") ?? []);
    const target = targets.find((item) => item.dataset.rowKey === key
      || (number !== undefined && item.dataset.prNumber === String(number)));
    (target ?? queueRef.current)?.focus();
  }, [open, selection]);

  const runAutopilotAction = useCallback(async (cmd: FactoryAutopilotCommand, notice?: string) => {
    if (!autopilot || !projectKey) return;
    const requestedKey = projectKey;
    setAutopilotBusy(true);
    setAutopilotError(undefined);
    setAutopilotNotice(undefined);
    try {
      const response = await autopilot(cmd) as (Partial<FactoryAutopilotProjectSnapshot> & { actionResult?: Record<string, unknown> }) | undefined;
      const isSnapshotResponse = Boolean(
        response
        && typeof response.projectKey === "string"
        && Array.isArray(response.runs),
      );
      const next = isSnapshotResponse
        ? (response as FactoryAutopilotProjectSnapshot)
        : await autopilot({
          action: "snapshot",
          projectKey: requestedKey,
          repository: projectOriginRepo,
        }) as FactoryAutopilotProjectSnapshot;
      if (activeProjectKeyRef.current === requestedKey) {
        setAutopilotSnapshot(next);
        if (notice) {
          const actionResult = response?.actionResult;
          const refusal = typeof actionResult?.settleRefusal === "string" ? actionResult.settleRefusal : undefined;
          const summary = typeof actionResult?.summary === "string" ? actionResult.summary : undefined;
          setAutopilotNotice(
            refusal
              ? `${notice} (thread not settled: ${refusal})`
              : summary
                ? `${notice}: ${summary}`
                : notice,
          );
        }
      }
    } catch (err) {
      if (activeProjectKeyRef.current === requestedKey) {
        setAutopilotError(err instanceof Error ? err.message : "Could not update Autopilot run.");
      }
    } finally {
      if (activeProjectKeyRef.current === requestedKey) {
        setAutopilotBusy(false);
      }
    }
  }, [autopilot, projectKey, projectOriginRepo]);

  const screen = (
    <div
      className="factory-screen"
      data-drawer={open}
      data-board-layout={boardRail ? "rail" : undefined}
    >
      {/* One toolbar row: the titlebar already names Factory, so the page
          title is for assistive technology only. */}
      <header className="factory-heading">
        <h1 className="factory-sr">
          {props.showDeliveryLoop
            ? "Delivery loop"
            : !props.showPolicy && task
              ? { prepare: "Make pull requests merge-ready", brief: "New project brief", decisions: "Project to-dos" }[task]
              : "Factory board"}
        </h1>
        <FactoryProjectBar projects={props.pickerProjects} selected={project} recents={recents} busy={pending}
          confirmed={board?.scope.projectKey === projectKey ? board?.repository : undefined}
          online={online}
          adding={props.adding}
          observedAt={board?.inventory?.authority.observedAt}
          showSurfaceSwitch={linearConnected}
          surface={activeSurface}
          onSelectSurface={selectSurface}
          onSelect={selectProject}
          onRefresh={() => {
            syncedInventoryAt.current = undefined;
            setAutopilotRefreshNonce((n) => n + 1);
            if (scope) void readScope(scope, undefined, true);
          }} />
      </header>
      {/* Banners are for conditions the operator must act on or know about.
          Routine reads report in the toolbar's refresh slot, so they never
          push the board down and snap it back. */}
      {props.listError ? <p className="factory-banner" role="alert">Could not load registered projects.</p> : null}
      {!online ? <p className="factory-banner">Network offline. Local branch evidence is still available.</p> : null}
      {error ? <p className="factory-banner" role="alert">{error}{board ? " Showing last confirmed evidence." : ""}</p> : null}
      {autopilotError ? <p className="factory-banner" role="alert">{autopilotError}</p> : null}
      {autopilotNotice ? <p className="factory-banner" role="status">{autopilotNotice}</p> : null}

      {props.showDeliveryLoop ? (
        deliveryLoopState.snapshot ? (
          <FactoryDeliveryLoopPanel
            key={deliveryLoopState.snapshot.projectKey}
            projectLabel={project?.label ?? "this project"}
            snapshot={deliveryLoopState.snapshot}
            busy={deliveryLoopState.busy}
            error={deliveryLoopState.error}
            onCommand={deliveryLoopState.runCommand}
          />
        ) : (
          <section className="factory-policy-panel" aria-label="Delivery loop">
            <div className="factory-policy-header">
              <div>
                <h2>Delivery loop</h2>
                <p className="factory-context">Loading delivery loop…</p>
              </div>
              <button className="button button--secondary" type="button" onClick={() => props.onToggleDeliveryLoop(false)}>
                Back to board
              </button>
            </div>
          </section>
        )
      ) : props.showPolicy ? (
        matchedAutopilotSnapshot ? (
          <FactoryPolicyPanel
            origin={project?.origin}
            project={project}
            api={api ?? undefined}
            snapshot={matchedAutopilotSnapshot}
            onOpenDecisions={api?.listThreadTodos
              ? () => {
                  const leave = () => {
                    setWalkthroughQueue(undefined);
                    setSelection(undefined);
                    props.onTogglePolicy(false);
                    setTask("decisions");
                  };
                  if (props.confirmLeave) props.confirmLeave(leave);
                  else leave();
                }
              : undefined}
            onBack={() => props.onTogglePolicy(false)}
          />
        ) : (
          <section className="factory-policy-panel" aria-label="Policy and observe ledger">
            <div className="factory-policy-header">
              <div>
                <h2>Autopilot policy &amp; observe ledger</h2>
                <p className="factory-context">Loading project policy…</p>
              </div>
              <button className="button button--secondary" type="button" onClick={() => props.onTogglePolicy(false)}>
                Back to board
              </button>
            </div>
          </section>
        )
      ) : walkthroughQueue && props.autopilot && projectKey ? (
        <div className="factory-workspace">
          <FactoryWalkthroughPanel
            queueId={walkthroughQueue}
            partition={walkthroughPartition}
            busy={autopilotBusy}
            onSetupSemiAuto={setupSemiAuto}
            actionMessage={autopilotNotice}
            actionError={autopilotError}
            onSelectQueue={(next) => {
              setSelection(undefined);
              setWalkthroughQueue(next);
            }}
            onBack={() => {
              setWalkthroughQueue(undefined);
              setAutopilotNotice(undefined);
            }}
            onPass={markPassed}
            onResetPassed={() => setPassedKeys(new Set())}
            onOpenThread={(threadRef) => void props.openThread(threadRef)}
            onOpenDrawer={(row) => select(row)}
            onRefreshDetails={(row) => {
              const num = row.pr?.number ?? row.run?.prNumber;
              const url = row.pr?.url ?? row.run?.prUrl;
              if (!num || !url) return;
              void runAutopilotAction({
                action: "refresh_pr_details",
                projectKey,
                runId: row.run?.id,
                prNumber: num,
                prUrl: url,
              }, `Refreshed PR #${num} details & seats`);
            }}
            onSnooze={(row, snoozedUntil) => {
              void runAutopilotAction({
                action: "snooze_run",
                projectKey,
                runId: row.run?.id,
                prNumber: row.pr?.number ?? row.run?.prNumber,
                prUrl: row.pr?.url ?? row.run?.prUrl,
                threadRef: row.linkedThread?.threadRef,
                snoozedUntil,
              }, snoozedUntil ? "Snoozed item" : "Unsnoozed item");
            }}
            onClosePr={(row, settleThread) => {
              const num = row.pr?.number ?? row.run?.prNumber;
              const url = row.pr?.url ?? row.run?.prUrl;
              if (!num || !url) return;
              void runAutopilotAction({
                action: "close_pr_and_settle",
                projectKey,
                runId: row.run?.id,
                prNumber: num,
                prUrl: url,
                settleThread,
              }, settleThread ? `Closed PR #${num} & settled thread` : `Closed PR #${num}`);
            }}
            onDispatchMessage={(row, message, reviewTiming: FactoryWalkthroughReviewTiming) => {
              const threadRef = row.linkedThread?.threadRef;
              if (!threadRef) return;
              void runAutopilotAction({
                action: "dispatch_thread_message",
                projectKey,
                runId: row.run?.id,
                prNumber: row.pr?.number ?? row.run?.prNumber,
                threadRef,
                message: message || undefined,
                reviewTiming,
              }, reviewTiming === "none" ? "Dispatched message to thread" : "Dispatched message & review");
            }}
            onSquashMerge={(row) => {
              const num = row.pr?.number ?? row.run?.prNumber;
              const url = row.pr?.url ?? row.run?.prUrl;
              if (!num || !url) return;
              void runAutopilotAction({
                action: "squash_merge_pr",
                projectKey,
                runId: row.run?.id,
                prNumber: num,
                prUrl: url,
                headOid: row.pr?.revision?.headOid ?? row.run?.headOid,
              }, `Squash-merged PR #${num}`);
            }}
            onQueueClientAutoMerge={(row) => {
              const num = row.pr?.number ?? row.run?.prNumber;
              const url = row.pr?.url ?? row.run?.prUrl;
              const headOid = row.pr?.revision?.headOid ?? row.run?.headOid;
              if (!num || !url || !headOid) return;
              void runAutopilotAction({
                action: "queue_client_auto_merge",
                projectKey,
                runId: row.run?.id,
                prNumber: num,
                prUrl: url,
                headOid,
              }, `Queued client auto-merge for PR #${num}`);
            }}
            onCancelClientAutoMerge={(row) => {
              if (!row.run?.id) return;
              void runAutopilotAction({
                action: "cancel_client_auto_merge",
                projectKey,
                runId: row.run.id,
              }, "Cancelled client auto-merge");
            }}
          />
          {selectedWalkthroughRow ? (
            <FactoryDecisionDrawer key={selection?.key} row={selectedWalkthroughRow}
              evidence={detail?.evidence ?? (selectedWalkthroughRow.branch ? board?.branch?.linked : undefined)} expected={detail?.expected}
              change={detail?.change}
              checks={detail?.checks} unavailable={detail?.unavailable ?? trackedDetail?.unavailable}
              observedAt={detail?.observedAt}
              trackedNumber={trackedPr?.number}
              busy={pending} autopilotBusy={autopilotBusy} online={online} canCompare={!!board?.branch && !!selectedWalkthroughRow.pr && !selectedWalkthroughRow.branch}
              drawerRef={drawerRef} titleRef={titleRef} onClose={close}
              openThread={props.openThread}
              projectKey={projectKey}
              submitPreparation={props.submit}
              startReview={api?.startReview}
              backendCatalogs={backendCatalogs}
              taskStarter={canStart && api && project ? () => factoryTaskStarter(api, project) : undefined}
              onPauseRun={(runId) => void runAutopilotAction({ action: "pause", projectKey, runId })}
              onResumeRun={(runId) => void runAutopilotAction({ action: "resume", projectKey, runId })}
              onTakeOverRun={(runId) => void runAutopilotAction({ action: "take_over", projectKey, runId })}
              onApproveCommit={(runId, commitOid) => void runAutopilotAction({
                action: "record_human_approval",
                projectKey,
                runId,
                actor: "operator",
                commitOid,
              })}
              onApproveSpec={(runId) => void runAutopilotAction({
                action: "spec_approved",
                projectKey,
                runId,
                actor: "operator",
              })}
              onCompare={() => {
                if (trackedPr) void readPr(trackedPr.number, true, { repositoryId: trackedPr.repositoryId });
                else if (prNumber !== undefined) void readPr(prNumber, true);
              }}
              onRefresh={(checks) => {
                if (prNumber !== undefined) void readPr(prNumber, false, { checks, refresh: checks === undefined });
                else if (trackedPr) void readPr(trackedPr.number, true, { repositoryId: trackedPr.repositoryId, refresh: true });
                else if (board?.branch) void readScope(board.scope, board.branch.request);
              }} />
          ) : null}
        </div>
      ) : (
        <div className="factory-workspace">
          <section
            className="factory-queue"
            data-view={viewMode}
            aria-label="Outcomes"
            tabIndex={-1}
            ref={queueRef}
            onKeyDown={(event) => moveRowFocus(event, viewMode)}
          >
            <div className="factory-task-bar">
              {/* An open task keeps Board even after its own tab goes away
                  (a refresh can empty Prepare), or nothing leads back. */}
              {project && api && (taskTabs.length || task) ? (
                <div className="factory-view-switch" role="group" aria-label="Project view">
                  <button
                    type="button"
                    className="factory-view-switch__button"
                    aria-pressed={!task}
                    onClick={() => showTask(undefined)}
                  >
                    Board
                  </button>
                  {taskTabs.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      className="factory-view-switch__button tooltip-target"
                      data-tooltip={tab.tooltip}
                      data-hot={tab.id === "decisions" && openDecisionCount > 0 && task !== "decisions" ? "true" : undefined}
                      aria-pressed={task === tab.id}
                      onClick={() => showTask(tab.id)}
                    >
                      {tab.label}
                      {tab.id === "decisions" && openDecisionCount > 0 ? (
                        <>{" "}<span className="factory-filter-count">{openDecisionCount}</span></>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
              {setupSemiAuto ? (
                <button type="button" className="factory-toolbar-button" onClick={setupSemiAuto}>Set up semi-auto</button>
              ) : null}
              <span className="factory-project-bar__spacer" />
              {task ? null : (
                <div className="factory-view-switch" role="group" aria-label="Board view">
                  <button
                    type="button"
                    className="factory-view-switch__button"
                    aria-pressed={viewMode === "kanban"}
                    onClick={() => updateViewMode("kanban")}
                  >
                    Kanban
                  </button>
                  <button
                    type="button"
                    className="factory-view-switch__button"
                    aria-pressed={viewMode === "list"}
                    onClick={() => updateViewMode("list")}
                  >
                    List
                  </button>
                  <button
                    type="button"
                    className="factory-view-switch__button"
                    aria-pressed={viewMode === "timeline"}
                    onClick={() => updateViewMode("timeline")}
                  >
                    Timeline
                  </button>
                </div>
              )}
            </div>
            {project && api ? (
              <>
                {props.submit && board?.scope.projectKey === projectKey && board?.inventory ? (
                  <div hidden={task !== "prepare"}>
                    <FactoryPreparation
                      key={project.key}
                      items={preparationItems}
                      submit={props.submit}
                      startReview={api.startReview}
                      backendCatalogs={backendCatalogs}
                      starter={canStart ? () => factoryTaskStarter(api, project) : undefined}
                      openThread={props.openThread}
                      onOpenDecisions={api.listThreadTodos ? () => setTask("decisions") : undefined}
                    />
                  </div>
                ) : null}
                {task === "decisions" && api.listThreadTodos ? (
                  <FactoryDecisionInbox
                    key={project.key}
                    projectKey={project.key}
                    projectRepositoryKeys={projectRepositoryKeys}
                    rows={activeProjectRows}
                    worktreeFolderRevision={worktreeFolderRevision}
                    sharedTodos={sharedTodos}
                    desktopApi={api}
                    list={api.listThreadTodos}
                    runAction={api.runThreadTodoAction}
                    resolveTodo={api.resolveThreadTodo}
                    onTodosChanged={api.onThreadTodosChanged}
                    onPromoteToBrief={canStart && props.submit ? promoteBacklogToBrief : undefined}
                    openThread={props.openThread}
                    localInstanceId={localInstanceId}
                    localMachineLabel={localMachineLabel}
                    startHostOptions={startHostOptions}
                    selectedTodoId={selectedTodoId}
                    onSelectTodoId={setSelectedTodoId}
                  />
                ) : null}
                <div hidden={task !== "brief"}>
                  <FactoryProjectBrief
                    key={project.key}
                    project={project}
                    api={api}
                    initialBrief={briefDraft?.text}
                    initialBriefNonce={briefDraft?.nonce}
                    onOpenDecisions={api.listThreadTodos ? () => setTask("decisions") : undefined}
                  />
                </div>
              </>
            ) : null}

            {board?.inventory?.truncated && (!task || task === "prepare") ? <p className="factory-queue-note">Showing the newest {board.inventory.pullRequests.length} open pull requests.</p> : null}
            {board?.branch && !board.inventory && !task ? <p className="factory-queue-note">Local evidence · pull requests have yet to be read.</p> : null}
            {/* The first read of a project has no board to keep painted, so it
                says so where the board will appear; nothing sits below it to shift. */}
            {task ? null : !board && pending ? (
              <p className="factory-queue-note">Reading pull requests…</p>
            ) : board && !rows.length ? (
              <div className="factory-empty">
                <h2>No open pull requests</h2>
                <p>Open a pull request on {board.repository.owner}/{board.repository.name} and refresh, or read a local branch.</p>
                {viewMode === "kanban" ? (
                  <dl className="factory-teach">
                    <div><dt>Needs you</dt><dd>Failed checks, merge conflicts, requested changes, and approval gates</dd></div>
                    <div><dt>Draft / Building</dt><dd>Draft PRs, local branches, and active agent threads working</dd></div>
                    <div><dt>Checks &amp; Review</dt><dd>Non-draft PRs with checks running or awaiting review clearance</dd></div>
                    <div><dt>Ready to land</dt><dd>Passing checks and a settled or approved review</dd></div>
                    <div><dt>Snoozed / Intake</dt><dd>Snoozed threads and untriaged intake items kept out of the main path</dd></div>
                  </dl>
                ) : (
                  <dl className="factory-teach">
                    <div><dt>Needs you</dt><dd>Decisions, failed checks, requested changes and approval gates</dd></div>
                    <div><dt>Agents working</dt><dd>Active builders, verifiers, reviewers and running checks</dd></div>
                    <div><dt>Waiting</dt><dd>Queued for clearance, paused runs, drafts and merge queue</dd></div>
                    <div><dt>Intake</dt><dd>Issues and alerts waiting for triage</dd></div>
                  </dl>
                )}
              </div>
            ) : rows.length ? (
              <>
                {props.autopilot && projectKey ? (
                  <div className="factory-walkthrough-bar" role="group" aria-label="Semi-auto walkthrough">
                    <span className="factory-walkthrough-bar-label">Walkthrough</span>
                    {FACTORY_WALKTHROUGH_QUEUES.map((id) => {
                      const count = walkthroughPartition.queues[id].length;
                      return (
                        <button
                          key={id}
                          type="button"
                          className="factory-walkthrough-launch"
                          data-hot={id === "needs_you" && count > 0}
                          onClick={() => {
                            setSelection(undefined);
                            setWalkthroughQueue(id);
                          }}
                        >
                          {FACTORY_WALKTHROUGH_QUEUE_META[id].label}{" "}
                          <span className="factory-filter-count">{count}</span>
                        </button>
                      );
                    })}
                    {walkthroughPartition.snoozed.length > 0 ? (
                      <span className="factory-context">
                        {walkthroughPartition.snoozed.length} snoozed
                      </span>
                    ) : null}
                  </div>
                ) : null}
                {viewMode === "kanban" ? (
                  <FactoryKanbanView
                    key={projectKey ?? "none"}
                    rows={rows}
                    selectedKey={selected?.key}
                    preparedPrUrls={preparedPrUrls}
                    drawerOpen={boardRail}
                    onSelect={select}
                  />
                ) : viewMode === "timeline" ? (
                  <FactoryTimelineView
                    key={projectKey ?? "none"}
                    rows={rows}
                    observedAt={board?.inventory?.authority.observedAt}
                    pending={pending}
                    selectedKey={selected?.key}
                    localMachineLabel={localMachineLabel}
                    onSelect={select}
                    onOpenThread={(threadRef) => void props.openThread(threadRef)}
                  />
                ) : (
                  <>
                    <div className="factory-filters" role="group" aria-label="Show lanes">
                      {FILTERS.map((name) => {
                        const count = name === "All" ? rows.length : rows.filter((row) => row.lane === name).length;
                        return (
                          <button key={name} type="button" className="factory-filter" aria-pressed={filter === name}
                            data-hot={name === "Needs you" && count > 0} onClick={() => setFilter(name)}>
                            {name} <span className="factory-filter-count">{count}</span>
                          </button>
                        );
                      })}
                    </div>
                    {FACTORY_LANES.filter((lane) => filter === "All" || lane === filter).map((lane) => (
                      <FactoryLaneView key={lane} lane={lane} rows={rows.filter((row) => row.lane === lane)}
                        selectedKey={selected?.key} onSelect={select} />
                    ))}
                  </>
                )}
              </>
            ) : null}
            {scope && !task ? (
              <details className="factory-scope">
                <summary>Read a local branch</summary>
                <FactoryBranchForm scope={scope} busy={pending}
                  observedRepository={board && repositoryId ? { scope: board.scope, id: repositoryId } : undefined}
                  onRead={(branchScope, candidate) => {
                    setSelection(undefined);
                    void readScope(branchScope, candidate);
                  }} />
              </details>
            ) : null}
          </section>
          {selectedWalkthroughRow ? (
            <FactoryDecisionDrawer key={selection?.key} row={selectedWalkthroughRow}
              evidence={detail?.evidence ?? (selectedWalkthroughRow.branch ? board?.branch?.linked : undefined)} expected={detail?.expected}
              change={detail?.change}
              checks={detail?.checks} unavailable={detail?.unavailable ?? trackedDetail?.unavailable}
              observedAt={detail?.observedAt}
              trackedNumber={trackedPr?.number}
              busy={pending} autopilotBusy={autopilotBusy} online={online} canCompare={!!board?.branch && !!selectedWalkthroughRow.pr && !selectedWalkthroughRow.branch}
              drawerRef={drawerRef} titleRef={titleRef} onClose={close}
              openThread={props.openThread}
              projectKey={projectKey}
              submitPreparation={props.submit}
              startReview={api?.startReview}
              backendCatalogs={backendCatalogs}
              taskStarter={canStart && api && project ? () => factoryTaskStarter(api, project) : undefined}
              onPauseRun={props.autopilot && projectKey ? (runId) => void runAutopilotAction({ action: "pause", projectKey, runId }) : undefined}
              onResumeRun={props.autopilot && projectKey ? (runId) => void runAutopilotAction({ action: "resume", projectKey, runId }) : undefined}
              onTakeOverRun={props.autopilot && projectKey ? (runId) => void runAutopilotAction({ action: "take_over", projectKey, runId }) : undefined}
              onApproveCommit={props.autopilot && projectKey
                ? (runId, commitOid) => void runAutopilotAction({
                  action: "record_human_approval",
                  projectKey,
                  runId,
                  actor: "operator",
                  commitOid,
                })
                : undefined}
              onApproveSpec={props.autopilot && projectKey
                ? (runId) => void runAutopilotAction({
                  action: "spec_approved",
                  projectKey,
                  runId,
                  actor: "operator",
                })
                : undefined}
              onCompare={() => {
                if (trackedPr) void readPr(trackedPr.number, true, { repositoryId: trackedPr.repositoryId });
                else if (prNumber !== undefined) void readPr(prNumber, true);
              }}
              onRefresh={(checks) => {
                if (prNumber !== undefined) void readPr(prNumber, false, { checks, refresh: checks === undefined });
                else if (trackedPr) void readPr(trackedPr.number, true, { repositoryId: trackedPr.repositoryId, refresh: true });
                else if (board?.branch) void readScope(board.scope, board.branch.request);
              }} />
          ) : null}
        </div>
      )}
    </div>
  );
  return <FactoryPrSummariesContext.Provider value={prSummaries}>{screen}</FactoryPrSummariesContext.Provider>;

  function showTask(next: typeof task) {
    setSelection(undefined);
    setTask(next);
  }

  function selectProject(next: FactoryProjectOption) {
    const apply = () => {
      setSelectedKey(next.key);
      setTask(undefined);
      setBriefDraft(undefined);
      setAutopilotSnapshot(undefined);
      setAutopilotError(undefined);
      setAutopilotNotice(undefined);
      setWalkthroughQueue(undefined);
      setPassedKeys(new Set());
      syncedInventoryAt.current = undefined;
      setRecents(recordFactoryRecent(next.key));
      setSelection(undefined);
      setFilter("All");
      props.onTogglePolicy(false);
      if (next.origin && navigator.onLine) {
        opened.current = true;
        void readScope({ projectKey: next.key, repository: next.origin.repository }, undefined, shouldRefreshOnReturn(recents.get(next.key)));
      }
    };
    if (props.showPolicy && props.confirmLeave && next.key !== selectedKey) {
      props.confirmLeave(apply);
    } else {
      apply();
    }
  }

  function updateViewMode(next: FactoryViewMode) {
    setViewMode(next);
    writeFactoryViewPreferences({ viewMode: next });
  }

  function select(row: FactoryRow) {
    setSelection({ key: row.key, number: row.pr?.number, repositoryId });
  }

  function close() {
    restore.current = selected ?? selection;
    setSelection(undefined);
  }
}

function FactoryLaneView(props: { lane: FactoryLane; rows: FactoryRow[]; selectedKey?: string; onSelect: (row: FactoryRow) => void }) {
  const { lane, rows } = props;
  return (
    <section className="factory-lane" aria-label={lane}>
      <h2>
        {lane}
        <SignalCount count={rows.length} tone={rows.length && lane === "Needs you" ? "active" : "idle"}
          indicator={<span className="factory-lane-mark" data-lane={lane} />} />
      </h2>
      {rows.length ? (
        <ul>{rows.map((row) => (
          <FactoryLaneRow key={row.key} row={row} selected={props.selectedKey === row.key} onSelect={props.onSelect} />
        ))}</ul>
      ) : <p className="factory-lane-empty">No outcomes</p>}
    </section>
  );
}

/**
 * A list row. Like a Kanban card, its select button covers the title only:
 * the PR chip in the context line is its own control, and other clicks on the
 * row select it.
 */
function FactoryLaneRow(props: { row: FactoryRow; selected: boolean; onSelect: (row: FactoryRow) => void }) {
  const { row, selected } = props;
  const statusId = useId();
  // Stable per PR revision, so the chip's memo holds across selections.
  const prSummary = useMemo(() => (row.pr ? factoryPrSummary(row.pr, row.evidence) : undefined), [row.pr, row.evidence]);
  const [, contextKind] = row.pr ? row.context.split(" · ", 2) : [];
  return (
    <li
      className="factory-row"
      data-selected={selected || undefined}
      onClick={(event) => {
        if (!isFactoryCardControlClick(event)) props.onSelect(row);
      }}
    >
      <span className="factory-row-text">
        <button className="factory-row__open" type="button" aria-expanded={selected}
          aria-controls={selected ? "factory-drawer" : undefined}
          // Described by the row's status, not the PR chip ("Open … in browser").
          aria-describedby={statusId}
          data-row-key={row.key} data-pr-number={row.pr?.number}
          onClick={() => props.onSelect(row)}>
          <strong>{row.title}</strong>{" "}
          {row.pr ? <span className="factory-sr">#{row.pr.number}</span> : null}
        </button>{" "}
        <span className="factory-context">
          {row.pr ? (
            <>
              <FactoryPrChip url={row.pr.url} number={row.pr.number} summary={prSummary} />
              {contextKind ? ` · ${contextKind}` : null}
            </>
          ) : row.context}
        </span>
      </span>{" "}
      <RowActivity row={row} />
      <span className="factory-row-status" id={statusId}>
        <FactoryTrackView track={factoryTrack(row)} />{" "}
        {row.role ? (
          <span className="factory-role-chip">
            <span className="factory-role-dot" aria-hidden="true" />
            {row.role}
          </span>
        ) : null}
        <span className="factory-row-reason">{row.reason}</span>
      </span>
    </li>
  );
}

function RowActivity({ row }: { row: FactoryRow }) {
  const activity = row.pr?.activity;
  if (!activity?.author && activity?.updatedAt === undefined && !activity?.size) return null;
  const size = activity.size;
  return (
    <span className="factory-row-activity">
      {activity.author ? <span>{activity.author} </span> : null}
      {activity.updatedAt !== undefined ? (
        <time dateTime={new Date(activity.updatedAt).toISOString()} title={`Updated ${formatFullTimestamp(activity.updatedAt)}`}>
          {formatRelativeTime(activity.updatedAt)}{" "}
        </time>
      ) : null}
      {size ? (
        <span>
          <span aria-hidden="true">+{size.additions} −{size.deletions}</span>
          <span className="factory-sr">{size.additions} lines added, {size.deletions} removed</span>{" "}
        </span>
      ) : null}
    </span>
  );
}

function moveRowFocus(event: KeyboardEvent<HTMLElement>, viewMode: FactoryViewMode) {
  const isHorizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
  const isVertical = event.key === "ArrowUp" || event.key === "ArrowDown";
  const isEdge = event.key === "Home" || event.key === "End";
  if (!isVertical && !isEdge && !(viewMode === "kanban" && isHorizontal)) return;

  const targets = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-row-key]"));
  const current = targets.findIndex((target) => target === event.target);
  if (current === -1) return;

  if (isEdge || viewMode === "list" || viewMode === "timeline") {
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
