import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FactoryUiCommand, FactoryUiCommandResult } from "@pwragent/shared/contracts/factory-tools";
import type { FactoryReviewCoverageUpdatedNotification } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  OperatorFocusFactoryQueueSummary,
  OperatorFocusSnapshot,
} from "@pwragent/shared/contracts/star-map-tools";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { canonicalRepositoryKeyFromPrUrl } from "@pwragent/shared/factory-federation";
import {
  partitionThreadTodosByStaleness,
  type ThreadTodoStalenessPrSummary,
  type ThreadTodoStalenessThreadContext,
} from "@pwragent/shared/thread-todo-staleness";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type {
  FactoryAutopilotCommand,
  FactoryAutopilotMode,
  FactoryAutopilotProjectSnapshot,
} from "@pwragent/shared/factory-autopilot";
import { factoryInventorySyncInputs } from "@pwragent/shared/factory-projection";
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
import { partitionWalkthroughQueues } from "@pwragent/shared/factory-walkthrough";
import { setConfiguredWorktreeFolder } from "@pwragent/shared/worktree-paths";
import type { NativeVoiceApi } from "../../../../shared/native-voice";
import { Select } from "../../components/Select";
import { LightningIcon } from "../../icons";
import { useDesktopApi } from "../../lib/desktop-api";
import { openExternalUrl } from "../../lib/open-external-url";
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
  useUnsavedSettingsGuard,
  type ConfirmSettingsLeave,
} from "../settings/UnsavedSettingsChanges";
import { FactoryBacklogView } from "./FactoryBacklogView";
import { FactoryDecisionDrawer } from "./FactoryDecisionDrawer";
import { FactoryDeliveryLoopPanel, useFactoryDeliveryLoop } from "./FactoryDeliveryLoopPanel";
import { FactoryKanbanView } from "./FactoryKanbanView";
import { FactoryMergeAllSheet } from "./FactoryMergeAllSheet";
import { FactoryPolicyPanel } from "./FactoryPolicyPanel";
import { FactoryPrSummariesContext } from "./FactoryPrChip";
import { boardPreparationItems, FactoryPreparation } from "./FactoryPreparation";
import { FactoryProjectBrief } from "./FactoryProjectBrief";
import { FactoryBranchForm, type AddProjectState } from "./FactoryProjectForm";
import { FactoryQueueRail } from "./FactoryQueueView";
import { FactoryRevertPrModal } from "./FactoryRevertPrModal";
import { FactoryModalSheet, FactoryShortcutsSheet, FactorySlideover } from "./FactorySlideover";
import { useStaleTodoKeepActiveIds } from "../thread-todos/stale-todo-keep-active";
import { FactoryTimelineView } from "./FactoryTimelineView";
import { FactoryViewBar } from "./FactoryViewBar";
import {
  factoryRows,
  rowToWalkthroughCandidate,
} from "./factory-board";
import { formatBacklogBriefDraft } from "./factory-federation-todos";
import { onFactoryHandoffsChanged, readFactoryHandoffs } from "./factory-handoffs";
import { factoryPrSummaries } from "./factory-pr-summary";
import {
  buildFactoryQueueItem,
  effectiveQueueRuntimeEntry,
  isTombstonePhase,
  nextOpenQueueItemId,
  partitionFactoryQueue,
  projectQueueItemToBoardRow,
  type FactoryQueueItem,
  type FactoryQueueRuntimeEntry,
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
  resolveFactoryMode,
  runFactoryUiCommand,
  type FactoryUiCommandContext,
} from "./factory-voice-focus";
import type { SubmitPreparation } from "./prepare-for-merge";
import { useFactoryBackendCatalogs } from "./useFactoryBackendCatalogs";
import { useFactoryFederationTodos } from "./useFactoryFederationTodos";
import { useFactoryFleetReads } from "./useFactoryFleetReads";
import { useFactoryKeyboard } from "./useFactoryKeyboard";
import "./factory.css";

const MODE_LABELS: Record<FactoryAutopilotMode, string> = {
  off: "Off",
  observe: "Observe",
  semi_auto: "Semi",
  enforce: "Enforce",
};

type FactoryOverlay = "policy" | "brief" | "mergeAll" | "keys" | "prepare" | null;
type PolicySlideoverTab = "autopilot" | "loop" | "ledger";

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
  const [overlay, setOverlay] = useState<FactoryOverlay>(null);
  const [policyTab, setPolicyTab] = useState<PolicySlideoverTab>("autopilot");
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

  const closeOverlay = useCallback(() => {
    if (overlay === "policy") {
      unsaved.confirmLeave(() => setOverlay(null));
    } else {
      setOverlay(null);
    }
  }, [overlay, unsaved]);

  const openPolicyOverlay = useCallback((tab: PolicySlideoverTab = "autopilot") => {
    if (overlay === "policy" && policyTab === tab) {
      unsaved.confirmLeave(() => setOverlay(null));
      return;
    }
    setPolicyTab(tab);
    setOverlay("policy");
  }, [overlay, policyTab, unsaved]);

  return unsaved.provide(
    <main className="document-window factory-window" aria-label="Factory" data-testid="factory-window">
      <header className="activity-titlebar">
        <BrandLockup variant="activity-titlebar" />
        <div className="activity-titlebar__breadcrumb">
          <span className="activity-titlebar__eyebrow">Factory</span>
        </div>
        <div className="activity-titlebar__spacer" />
        {registeredProjects.length > 0 ? (
          <div className="factory-titlebar-status">
            {titlebarSnapshot ? (
              <span className="factory-titlebar-spend">
                Today ${titlebarSnapshot.todaySpendUsd.toFixed(2)} of ${titlebarSnapshot.dailySpendCapUsd.toFixed(0)}
              </span>
            ) : null}
            <button
              type="button"
              className="factory-mode-pill"
              data-mode={mode}
              aria-haspopup="dialog"
              aria-expanded={overlay === "policy"}
              data-testid="factory-autopilot-pill"
              onClick={() => openPolicyOverlay("autopilot")}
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
        <FactoryWorkspace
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
          policyTab={policyTab}
          setOverlay={setOverlay}
          setPolicyTab={setPolicyTab}
          closeOverlay={closeOverlay}
          openPolicyOverlay={openPolicyOverlay}
          confirmLeave={unsaved.confirmLeave}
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
        if (result.ok) onAdded(result.directoryKey);
        else setError(result.message);
      } catch {
        setError("Could not add that folder.");
      } finally {
        setBusy(false);
      }
    })();
  }, [onAdded, pick, register, track]);
  return pick && register ? { add: () => addPath(), addPath, busy, error } : undefined;
}

function FirstRun(props: { listError: boolean; listing: boolean; adding?: AddProjectState; onRetry: () => void }) {
  return (
    <div className="factory-initial factory-first-run">
      <h1>Watch every change on its way to main</h1>
      {props.listError ? <p role="alert">Could not load registered projects.</p> : null}
      <ol className="factory-steps">
        <li><span><strong>Add a project.</strong> Choose a Git checkout whose origin is on GitHub.</span></li>
        <li><span><strong>Factory builds your morning queue.</strong> Ready pull requests, blockers, and reviews sort themselves cleanly.</span></li>
        <li><span><strong>Decide in 30 seconds.</strong> Inspect the proof strip and merge, review, or fix in one click.</span></li>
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

const INVENTORY_RETURN_REFRESH_MS = 15 * 60_000;

function FactoryWorkspace(props: {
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
  policyTab: PolicySlideoverTab;
  setOverlay: (overlay: FactoryOverlay) => void;
  setPolicyTab: (tab: PolicySlideoverTab) => void;
  closeOverlay: () => void;
  openPolicyOverlay: (tab?: PolicySlideoverTab) => void;
  confirmLeave?: ConfirmSettingsLeave;
  onAutopilotSnapshot: (snapshot: FactoryAutopilotProjectSnapshot | undefined) => void;
  onFactoryFocusChange: (snapshot: OperatorFocusSnapshot) => void;
  onRegisterCommandRunner: (runner: ((command: FactoryUiCommand) => Promise<FactoryUiCommandResult>) | null) => void;
}) {
  const api = useDesktopApi();
  const initialPrefs = useMemo(() => readFactoryViewPreferences(), []);

  const [homeView, setHomeView] = useState<FactoryHomeView>(initialPrefs.homeView);
  const homeViewRef = useRef<FactoryHomeView>(homeView);
  homeViewRef.current = homeView;
  const [boardViewMode, setBoardViewMode] = useState<FactoryViewMode>(initialPrefs.viewMode);
  const [scope, setScope] = useState<"all" | string>(() => {
    if (props.added?.key && props.projects.some((p) => p.key === props.added?.key)) {
      return props.added.key;
    }
    if (initialPrefs.scope !== "all" && props.projects.some((p) => p.key === initialPrefs.scope)) {
      return initialPrefs.scope;
    }
    return "all";
  });
  const [scopeOpen, setScopeOpen] = useState(false);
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
  const [boardSelectedRowKey, setBoardSelectedRowKey] = useState<string | undefined>(undefined);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [briefProjectKey, setBriefProjectKey] = useState<string | undefined>(undefined);
  const [briefDraft, setBriefDraft] = useState<{ text: string; nonce: number }>();

  const [autopilotSnapshots, setAutopilotSnapshots] = useState<Record<string, FactoryAutopilotProjectSnapshot | undefined>>({});
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [autopilotError, setAutopilotError] = useState<string>();
  const [autopilotRefreshNonce, setAutopilotRefreshNonce] = useState(0);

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
  const requestedPrDetailsRef = useRef<Set<string>>(new Set());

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

  // Resolve valid scope (if selected project was removed, fall back to All projects).
  const activeScope: "all" | string = scope === "all" || props.projects.some((p) => p.key === scope) ? scope : "all";
  const singleProject = activeScope === "all"
    ? undefined
    : props.projects.find((p) => p.key === activeScope);
  const primaryProject = singleProject ?? props.projects.find((p) => p.origin) ?? props.projects[0];
  const scopedProjects = useMemo(
    () => (singleProject ? [singleProject] : props.projects),
    [props.projects, singleProject],
  );
  const projectByKey = useMemo(
    () => new Map(props.projects.map((p) => [p.key, p])),
    [props.projects],
  );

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
    setScope(match.key);
    writeFactoryViewPreferences({ scope: match.key });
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

  useEffect(() => {
    const onAgentEvent = api?.onAgentEvent;
    if (!onAgentEvent) return undefined;
    const unsubscribe = onAgentEvent((event: AgentEvent) => {
      if (event.federationTarget?.scope === "remote") return;
      if (event.notification.method !== "factory/reviewCoverage/updated") return;
      const notification = event.notification as FactoryReviewCoverageUpdatedNotification;
      const targetKey = notification.params.projectKey;
      if (!scopedProjectsRef.current.some((p) => p.key === targetKey)) return;
      coverageGenRef.current += 1;
      dirtyCoverageKeysRef.current.add(targetKey);
      if (coverageTimerRef.current !== undefined) clearTimeout(coverageTimerRef.current);
      coverageTimerRef.current = setTimeout(() => {
        coverageTimerRef.current = undefined;
        flushDirtyCoverage();
      }, REVIEW_COVERAGE_REFRESH_DEBOUNCE_MS);
    });
    return () => {
      if (coverageTimerRef.current !== undefined) {
        clearTimeout(coverageTimerRef.current);
        coverageTimerRef.current = undefined;
      }
      unsubscribe();
    };
  }, [api?.onAgentEvent, flushDirtyCoverage]);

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

  // Load Autopilot policy snapshots for primary project (and sync inventory).
  const primaryProjectKey = primaryProject?.key;
  const primaryProjectOriginRepo = primaryProject?.origin
    ? `${primaryProject.origin.owner}/${primaryProject.origin.repository}`
    : undefined;
  const activeAutopilotSnapshot = primaryProjectKey ? autopilotSnapshots[primaryProjectKey] : undefined;

  useEffect(() => {
    props.onAutopilotSnapshot(activeAutopilotSnapshot);
  }, [activeAutopilotSnapshot, props.onAutopilotSnapshot]);

  useEffect(() => {
    if (!props.autopilot || !primaryProjectKey) return undefined;
    let active = true;
    void props.autopilot({
      action: "snapshot",
      projectKey: primaryProjectKey,
      repository: primaryProjectOriginRepo,
    }).then(
      (result) => {
        if (!active) return;
        setAutopilotSnapshots((prev) => ({
          ...prev,
          [primaryProjectKey]: result as FactoryAutopilotProjectSnapshot,
        }));
        setAutopilotError(undefined);
      },
      () => undefined,
    );
    return () => { active = false; };
  }, [props.autopilot, primaryProjectKey, primaryProjectOriginRepo, autopilotRefreshNonce]);

  // Sync observed inventory into Autopilot runs (zero extra GitHub queries).
  useEffect(() => {
    if (!props.autopilot) return;
    for (const project of scopedProjects) {
      const entry = fleet.entriesByProject.get(project.key);
      const inventory = entry?.inventory;
      if (!inventory?.repository.id || inventory.projectKey !== project.key) continue;
      const syncKey = `${inventory.projectKey}:${inventory.repository.id}:${inventory.authority.observedAt}:${inventory.pullRequests.length}:${autopilotRefreshNonce}`;
      if (syncedInventoryRef.current[project.key] === syncKey) continue;
      syncedInventoryRef.current[project.key] = syncKey;
      void props.autopilot({
        action: "sync_inventory",
        projectKey: project.key,
        repository: `${inventory.repository.owner}/${inventory.repository.name}`,
        repositoryId: inventory.repository.id,
        pullRequests: factoryInventorySyncInputs(inventory.pullRequests),
      }).then(
        (result) => {
          setAutopilotSnapshots((prev) => ({
            ...prev,
            [project.key]: result as FactoryAutopilotProjectSnapshot,
          }));
        },
        () => {
          if (syncedInventoryRef.current[project.key] === syncKey) {
            delete syncedInventoryRef.current[project.key];
          }
        },
      );
    }
  }, [props.autopilot, fleet.entriesByProject, scopedProjects, autopilotRefreshNonce]);

  const deliveryLoopState = useFactoryDeliveryLoop({
    command: props.deliveryLoop,
    projectKey: primaryProjectKey,
    linearTeamKey: activeAutopilotSnapshot?.policy.intake.linearTeam,
    refreshNonce: autopilotRefreshNonce,
  });

  // Build rows & queue items across all loaded projects (O(projects * PRs), single pass!).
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
    let total = 0;

    for (const project of props.projects) {
      const entry = fleet.entriesByProject.get(project.key);
      if (entry?.error) {
        failed.push({ projectKey: project.key, label: project.label, error: entry.error });
      }
      if (!entry?.inventory && !entry?.branch) {
        counts.set(project.key, 0);
        reviewCounts.set(project.key, 0);
        continue;
      }
      const evidenceMap = new Map<number, FactoryEvidenceSnapshot>();
      for (const [prNum, detail] of entry.details) {
        if (detail.evidence) evidenceMap.set(prNum, detail.evidence);
      }
      const ap = autopilotSnapshots[project.key];
      const projectRows = factoryRows(
        entry.inventory,
        entry.branch,
        evidenceMap,
        ap?.runs ?? [],
        ap?.linkedThreadsByPrUrl ?? {},
      );
      counts.set(project.key, projectRows.length);
      total += projectRows.length;
      const repoSlug = entry.repository
        ? `${entry.repository.owner}/${entry.repository.name}`
        : project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined;

      let projectReviews = 0;
      let latestUpdatedAt = 0;
      for (const row of projectRows) {
        const prNum = row.pr?.number;
        const detail = prNum !== undefined ? entry.details.get(prNum) : undefined;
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
          policyPending: Boolean(props.autopilot && !ap?.policy),
        });
        items.push(item);
        if (item.section === "ready" || item.section === "needs_you") {
          projectReviews += 1;
        }
        const updatedAt = row.pr?.activity?.updatedAt ?? row.run?.updatedAt ?? 0;
        if (updatedAt > latestUpdatedAt) latestUpdatedAt = updatedAt;
      }
      reviewCounts.set(project.key, projectReviews);
      if (latestUpdatedAt > 0) lastActivity.set(project.key, latestUpdatedAt);
    }

    return {
      allQueueItems: items,
      projectItemCounts: counts,
      projectReviewCounts: reviewCounts,
      projectLastActivityAt: lastActivity,
      totalProjectItemCount: total,
      failedProjects: failed,
    };
  }, [autopilotSnapshots, fleet.entriesByProject, props.autopilot, props.projects]);

  const scopedQueueItems = useMemo(
    () => (activeScope === "all"
      ? allQueueItems
      : allQueueItems.filter((item) => item.projectKey === activeScope)),
    [activeScope, allQueueItems],
  );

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
    enabled: Boolean(api?.startReview),
    rows: scopedRows,
    localInstanceId: federationTodos.localInstanceId,
  });

  const openQueueCount = useMemo(
    () => partition.railOrder.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow)?.phase)).length,
    [mergedRuntimeById, partition.railOrder, snoozeClockNow],
  );

  const openReadyItems = useMemo(
    () => partition.ready.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow)?.phase)),
    [mergedRuntimeById, partition.ready, snoozeClockNow],
  );

  const factoryThreadStalenessByKey = useMemo(() => {
    const map = new Map<string, ThreadTodoStalenessThreadContext>();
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
          const prs = existing.prs ? [...existing.prs, prSummary] : [prSummary];
          map.set(key, { ...existing, running: existing.running || linked.running, prs });
        } else {
          map.set(key, { threadKey: key, running: linked.running, prs: [prSummary] });
        }
      }
    }
    return map;
  }, [allQueueItems]);

  const backlogTodos = useMemo(() => {
    const source = activeScope === "all"
      ? (federationTodos.sharedTodos.todos ?? [])
      : federationTodos.projectTodos;
    return source.filter((todo) => (!todo.status || todo.status === "open") && todo.action?.type !== "merge_pull_request");
  }, [activeScope, federationTodos.projectTodos, federationTodos.sharedTodos.todos]);
  const backlogStaleness = useMemo(
    () => partitionThreadTodosByStaleness(backlogTodos, factoryThreadStalenessByKey, {
      now: Date.now(),
      keepActiveIds: staleTodoKeepActiveIds,
    }),
    [backlogTodos, factoryThreadStalenessByKey, staleTodoKeepActiveIds],
  );
  const deliveryLoopOpenCount = useMemo(() => {
    const snap = deliveryLoopState.snapshot;
    if (!snap) return 0;
    if (activeScope !== "all" && snap.projectKey !== activeScope) return 0;
    return snap.issues.filter((i) => i.state !== "done").length;
  }, [activeScope, deliveryLoopState.snapshot]);
  const backlogCount = backlogStaleness.active.length + deliveryLoopOpenCount;

  // Keep selectedQueueId pointing at a valid rail item (defaults to first rail item).
  const activeQueueItem = useMemo(() => {
    if (selectedQueueId && itemById.has(selectedQueueId)) {
      const found = itemById.get(selectedQueueId);
      if (found && partition.railOrder.some((entry) => entry.id === found.id)) return found;
    }
    return partition.railOrder[0];
  }, [itemById, partition.railOrder, selectedQueueId]);

  const boardSelectedPrRef = useRef<{ projectKey: string; prNumber: number } | undefined>(undefined);
  const activeBoardItem = useMemo(() => {
    if (!boardSelectedRowKey) return undefined;
    const exact = itemByRowKey.get(boardSelectedRowKey);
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
  }, [boardSelectedRowKey, itemByRowKey, scopedQueueItems]);
  const activeDrawerItem = homeView === "queue" ? activeQueueItem : homeView === "board" ? activeBoardItem : undefined;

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

  const scheduleAutoAdvance = useCallback((fromId: string) => {
    if (homeView !== "queue") return;
    if (advanceTimerRef.current !== undefined) window.clearTimeout(advanceTimerRef.current);
    advanceTimerRef.current = window.setTimeout(() => {
      advanceTimerRef.current = undefined;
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
    setSelectedQueueId(id);
    setFeedbackOpen(false);
    // Lock rail ordering on first interaction so refreshes never shift items above selection.
    setPinnedRailOrder((prev) => prev ?? partition.railOrder.map((item) => item.id));
    if (fromPointer) {
      requestAnimationFrame(() => titleRef.current?.focus({ preventScroll: true }));
    }
  }, [activeQueueItem, clearArmed, partition.railOrder]);

  const stepQueue = useCallback((delta: 1 | -1) => {
    const order = partition.railOrder;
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
    setSelectedQueueId(nextItem.id);
    setFeedbackOpen(false);
    const rowEl = rowRefs.current[nextItem.id];
    if (rowEl) {
      rowEl.focus({ preventScroll: true });
      rowEl.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeQueueItem, clearArmed, partition.railOrder]);

  const handleSelectScope = useCallback((nextScope: "all" | string) => {
    const picked = props.pickerProjects.find((p) => p.key === nextScope);
    if (picked?.requiresRegistration) {
      props.adding?.addPath(picked.path, picked.tracked === false && picked.origin ? picked.key : undefined);
      return;
    }
    setScope(nextScope);
    writeFactoryViewPreferences({ scope: nextScope });
    if (nextScope !== "all") {
      setRecentProjectKeys(recordRecentFactoryProjectKey(nextScope));
    }
    setPinnedRailOrder(undefined);
    setRuntimeById({});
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

  const handleSelectHomeView = useCallback((nextView: FactoryHomeView) => {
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
        setAutopilotSnapshots((prev) => ({
          ...prev,
          [projectKey]: response as FactoryAutopilotProjectSnapshot,
        }));
      } else {
        const proj = projectByKey.get(projectKey);
        const snap = await props.autopilot({
          action: "snapshot",
          projectKey,
          repository: proj?.origin ? `${proj.origin.owner}/${proj.origin.repository}` : undefined,
        }) as FactoryAutopilotProjectSnapshot;
        setAutopilotSnapshots((prev) => ({ ...prev, [projectKey]: snap }));
      }
    } catch (cause) {
      setAutopilotError(cause instanceof Error ? cause.message : "Could not update Autopilot run.");
    } finally {
      setAutopilotBusy(false);
    }
  }, [projectByKey, props.autopilot]);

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
    setBoardSelectedRowKey(undefined);
    setFeedbackOpen(false);
  }, []);

  const openBoardDrawer = useCallback((rowKey: string) => {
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
    boardDrawerOpen: Boolean(homeView === "board" && activeBoardItem),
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
      if (activeDrawerItem.section === "ready" || activeDrawerItem.requiresAck) return;
      drawerRef.current?.querySelector<HTMLButtonElement>('[data-testid="factory-decision-primary"]')?.click();
    },
    onSnooze: () => {
      if (!activeDrawerItem?.row.pr) return;
      snoozeItem(activeDrawerItem);
    },
    onOpenThread: () => {
      const ref = activeDrawerItem?.row.linkedThread?.threadRef ?? activeDrawerItem?.row.pr?.localState?.threads[0]?.threadRef;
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
  const boardDrawerOpen = homeView === "board" && Boolean(activeBoardItem) && props.overlay === null;
  useDismissableLayer({
    open: boardDrawerOpen,
    onDismiss: closeBoardDrawer,
    surfaceRef: drawerRef,
  });

  // Operator focus + Director Voice command runner wiring.
  const walkthroughPartition = useMemo(
    () => partitionWalkthroughQueues(scopedRows.map(rowToWalkthroughCandidate), { now: Date.now() }),
    [scopedRows],
  );
  const currentVoiceMode = resolveFactoryMode({
    showPolicy: props.overlay === "policy",
    walkthroughActive: false,
    task: props.overlay === "brief" ? "brief" : props.overlay === "prepare" ? "prepare" : undefined,
    homeView,
  });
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
  const focusSnapshot = useMemo(
    () => buildFactoryFocusSnapshot({
      projectKey: singleProject?.key ?? primaryProjectKey,
      repository: currentRepoSlug,
      mode: currentVoiceMode,
      focusedRow: activeDrawerItem?.row,
      queueRows: partition.railOrder.map((i) => i.row),
      queueSummary: voiceQueueSummary,
    }),
    [activeDrawerItem?.row, currentRepoSlug, currentVoiceMode, partition.railOrder, primaryProjectKey, singleProject?.key, voiceQueueSummary],
  );
  useEffect(() => {
    props.onFactoryFocusChange(focusSnapshot);
  }, [focusSnapshot, props.onFactoryFocusChange]);

  const uiCommandContextRef = useRef<FactoryUiCommandContext>({} as FactoryUiCommandContext);
  uiCommandContextRef.current = {
    projectOptions: props.projects,
    projectKey: singleProject?.key ?? primaryProjectKey,
    currentRepositorySlug: currentRepoSlug,
    currentMode: currentVoiceMode,
    rows: scopedRows,
    queueRows: partition.railOrder.map((item) => item.row),
    selectedRow: activeDrawerItem?.row,
    focusedRow: activeDrawerItem?.row,
    walkthroughQueue: undefined,
    walkthroughPartition,
    selectedTodoId: undefined,
    repositoryId: primaryProjectKey ? fleet.entriesByProject.get(primaryProjectKey)?.inventory?.repository.id : undefined,
    queueSummary: voiceQueueSummary,
    setHomeView: handleSelectHomeView,
    selectProject: (project) => handleSelectScope(project.key),
    select: (row) => {
      const matched = itemByRowKey.get(row.key);
      if (homeViewRef.current === "queue" && matched) setSelectedQueueId(matched.id);
      else setBoardSelectedRowKey(row.key);
    },
    setSelection: (sel) => {
      if (!sel) {
        setBoardSelectedRowKey(undefined);
        return;
      }
      const matched = itemByRowKey.get(sel.key);
      if (homeViewRef.current === "queue" && matched) setSelectedQueueId(matched.id);
      else setBoardSelectedRowKey(sel.key);
    },
    setTask: (task) => {
      if (task === "brief") openBriefForProject();
      else if (task === "decisions") handleSelectHomeView("backlog");
      else if (task === "prepare") props.setOverlay("prepare");
      else props.setOverlay(null);
    },
    setWalkthroughQueue: (queueId) => {
      if (queueId !== undefined) handleSelectHomeView("queue");
    },
    setSelectedTodoId: () => undefined,
    markPassed: () => undefined,
    readPr: (prNumber, compare) => {
      if (!primaryProject) return;
      void fleet.readPrDetail({ project: primaryProject, prNumber, compare });
    },
    onTogglePolicy: (show) => {
      if (show) props.openPolicyOverlay("autopilot");
      else props.closeOverlay();
    },
    onFactoryFocusChange: props.onFactoryFocusChange,
    publishOperatorFocus: api?.publishOperatorFocus,
  };
  useEffect(() => {
    props.onRegisterCommandRunner((command) => runFactoryUiCommand(command, uiCommandContextRef.current));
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

  const renderDrawer = (item: FactoryQueueItem, closable: boolean) => {
    const project = projectByKey.get(item.projectKey);
    const fleetEntry = fleet.entriesByProject.get(item.projectKey);
    const prNumber = item.row.pr?.number;
    const detail = prNumber !== undefined ? fleetEntry?.details.get(prNumber) : undefined;
    const rt = effectiveQueueRuntimeEntry(item, mergedRuntimeById[item.id], snoozeClockNow);

    const trackedNumber = item.row.branch && !item.row.pr && item.row.branch.workItem.provider === "github"
      && item.row.branch.workItem.kind === "pull_request"
      ? item.row.branch.workItem.number
      : undefined;

    return (
      <FactoryDecisionDrawer
        key={item.id}
        row={item.row}
        queueItem={item}
        queueRuntime={rt}
        projectLabel={item.projectLabel}
        showRepo={activeScope === "all"}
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
  const briefProjectOptions = useMemo(
    () => props.projects.map((p) => ({ value: p.key, label: p.label })),
    [props.projects],
  );

  return (
    <FactoryPrSummariesContext.Provider value={prSummaries}>
      <div className="factory-v3-shell">
        <h1 className="factory-sr">Factory board</h1>
        <FactoryViewBar
          scope={activeScope}
          projects={props.pickerProjects}
          projectItemCounts={projectItemCounts}
          projectReviewCounts={projectReviewCounts}
          projectLastActivityAt={projectLastActivityAt}
          recentProjectKeys={recentProjectKeys}
          totalItemCount={totalProjectItemCount}
          scopeOpen={scopeOpen}
          onToggleScopeMenu={setScopeOpen}
          onSelectScope={handleSelectScope}
          onAddProject={props.adding?.add}
          addingProject={props.adding?.busy}
          homeView={homeView}
          onSelectHomeView={handleSelectHomeView}
          queueCount={openQueueCount}
          backlogCount={backlogCount}
          boardViewMode={boardViewMode}
          onSelectBoardViewMode={handleSelectBoardViewMode}
          onOpenBrief={canStart && props.submit && briefProject ? () => openBriefForProject() : undefined}
          observedAt={oldestObservedAt}
          busy={fleet.pending}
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
        {autopilotError ? <p className="factory-banner" role="alert">{autopilotError}</p> : null}

        <div className="factory-v3-body">
          {homeView === "queue" ? (
            <div className="factory-split">
              <FactoryQueueRail
                partition={partition}
                showRepo={activeScope === "all"}
                selectedId={activeQueueItem?.id}
                runtime={mergedRuntimeById}
                failedProjects={failedProjects.filter((f) => activeScope === "all" || f.projectKey === activeScope)}
                onRetryProject={(key) => {
                  const project = projectByKey.get(key);
                  if (project) void fleet.readProjects([project], { refresh: true });
                }}
                onSelect={handleSelectQueueItem}
                onMergeAll={() => props.setOverlay("mergeAll")}
                onJumpBoard={(subView) => {
                  handleSelectBoardViewMode(subView);
                  handleSelectHomeView("board");
                }}
                rowRefs={rowRefs}
              />
              {activeQueueItem ? (
                renderDrawer(activeQueueItem, false)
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
              <div className="factory-board-v3__bar">
                <span className="factory-num">
                  {scopedRows.length} {scopedRows.length === 1 ? "pull request" : "pull requests"}
                </span>
                {singleProject ? (() => {
                  const singleRepo = fleet.entriesByProject.get(singleProject.key)?.repository;
                  const slug = singleRepo
                    ? `${singleRepo.owner}/${singleRepo.name}`
                    : singleProject.origin ? `${singleProject.origin.owner}/${singleProject.origin.repository}` : undefined;
                  return slug ? <span className="factory-mono">{slug}</span> : null;
                })() : null}
                {unstartedPrepareItems.length > 0 ? (
                  <button
                    type="button"
                    className="button button--secondary factory-btn--sm factory-board-v3__batch"
                    data-testid="factory-board-batch"
                    onClick={() => props.setOverlay("prepare")}
                  >
                    <LightningIcon size={13} />
                    {actionablePrepareCount > 0
                      ? `Fix & review ${actionablePrepareCount} unstarted…`
                      : "Fix & review…"}
                  </button>
                ) : null}
              </div>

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

                {activeBoardItem ? renderDrawer(activeBoardItem, true) : null}
              </div>
            </div>
          ) : (
            <FactoryBacklogView
              scope={activeScope}
              preFiltered={activeScope !== "all"}
              projects={props.projects}
              todos={activeScope === "all" ? (federationTodos.sharedTodos.todos ?? []) : federationTodos.projectTodos}
              peerLabels={federationTodos.sharedTodos.peerLabels}
              disconnectedInstanceIds={federationTodos.sharedTodos.disconnectedInstanceIds}
              localInstanceId={federationTodos.localInstanceId}
              localMachineLabel={federationTodos.localMachineLabel}
              startHostOptions={federationTodos.startHostOptions}
              deliveryLoopSnapshot={deliveryLoopState.snapshot}
              deliveryLoopBusy={deliveryLoopState.busy}
              onDeliveryLoopCommand={props.deliveryLoop ? deliveryLoopState.runCommandResult : undefined}
              desktopApi={api ?? undefined}
              onPromoteToBrief={canStart && props.submit ? handlePromoteBacklogToBrief : undefined}
              onOpenThread={(ref) => void props.openThread(ref)}
              onOpenDeliveryLoopSettings={() => props.openPolicyOverlay("loop")}
              onTodosRefresh={federationTodos.sharedTodos.refresh}
              threadStalenessByKey={factoryThreadStalenessByKey}
            />
          )}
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
            footer={<span>Lands in Board → Draft / Building</span>}
          >
            <div className="factory-slideover__field">
              <label id="factory-brief-project-label" htmlFor="factory-brief-project">Project</label>
              <Select
                id="factory-brief-project"
                aria-labelledby="factory-brief-project-label"
                value={briefProject.key}
                options={briefProjectOptions}
                onChange={(value) => setBriefProjectKey(value)}
              />
            </div>
            <FactoryProjectBrief
              key={briefProject.key}
              project={briefProject}
              api={api}
              initialBrief={briefDraft?.text}
              initialBriefNonce={briefDraft?.nonce}
              onOpenDecisions={() => {
                props.closeOverlay();
                handleSelectHomeView("backlog");
              }}
            />
            <ul className="factory-gate-list">
              <li>
                <span>New worktree · {briefProject.label}</span>
                <span className="factory-context">Isolated</span>
              </li>
              <li>
                <span><strong>Stops at Human Review</strong> — never merges</span>
                <span className="factory-context">Policy</span>
              </li>
            </ul>
          </FactorySlideover>
        ) : null}

        {props.overlay === "policy" ? (
          <FactorySlideover
            title="Autopilot & delivery"
            titleId="factory-policy-title"
            testId="factory-policy-slideover"
            onClose={props.closeOverlay}
            headerTabs={(
              <div className="factory-slideover__tabbar" role="tablist" aria-label="Autopilot sections">
                <button
                  type="button"
                  role="tab"
                  aria-selected={props.policyTab === "autopilot"}
                  onClick={() => props.setPolicyTab("autopilot")}
                >
                  Autopilot
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={props.policyTab === "loop"}
                  onClick={() => props.setPolicyTab("loop")}
                >
                  Delivery loop
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={props.policyTab === "ledger"}
                  onClick={() => props.setPolicyTab("ledger")}
                >
                  Observe ledger
                </button>
              </div>
            )}
          >
            {props.policyTab === "loop" ? (
              deliveryLoopState.snapshot ? (
                <FactoryDeliveryLoopPanel
                  key={deliveryLoopState.snapshot.projectKey}
                  projectLabel={primaryProject?.label ?? "this project"}
                  snapshot={deliveryLoopState.snapshot}
                  busy={deliveryLoopState.busy}
                  error={deliveryLoopState.error}
                  onCommand={deliveryLoopState.runCommand}
                />
              ) : (
                <p className="factory-context">
                  {props.deliveryLoop ? "Loading delivery loop…" : "Delivery loop is not configured for this project."}
                </p>
              )
            ) : activeAutopilotSnapshot ? (
              props.policyTab === "ledger" ? (
                <ObserveLedgerSummary snapshot={activeAutopilotSnapshot} />
              ) : (
                <FactoryPolicyPanel
                  embedded
                  origin={primaryProject?.origin}
                  project={primaryProject}
                  api={api ?? undefined}
                  snapshot={activeAutopilotSnapshot}
                  onOpenDecisions={api?.listThreadTodos ? () => {
                    const leave = () => {
                      props.setOverlay(null);
                      handleSelectHomeView("backlog");
                    };
                    if (props.confirmLeave) props.confirmLeave(leave);
                    else leave();
                  } : undefined}
                />
              )
            ) : (
              <p className="factory-context">Loading project policy…</p>
            )}
          </FactorySlideover>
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
    </FactoryPrSummariesContext.Provider>
  );
}

function ObserveLedgerSummary({ snapshot }: { snapshot: FactoryAutopilotProjectSnapshot }) {
  const { observeSummary, observeEntries } = snapshot;
  return (
    <div className="factory-ledger-summary">
      <dl className="factory-kv">
        <dt>Window</dt><dd className="factory-num">{observeSummary.windowDays} days</dd>
        <dt>Merged</dt><dd className="factory-num">{observeSummary.mergedCount}</dd>
        <dt>Reverted</dt><dd className="factory-num">{observeSummary.revertedCount}</dd>
        <dt>Spend</dt><dd className="factory-num">${observeSummary.spendUsd.toFixed(2)} of ${observeSummary.capUsd.toFixed(0)}</dd>
      </dl>
      {observeEntries.length === 0 ? (
        <p className="factory-context">No observe ledger entries recorded yet.</p>
      ) : (
        <ul className="factory-gate-list">
          {observeEntries.slice(0, 20).map((entry) => (
            <li key={entry.id}>
              <span>
                {entry.prNumber !== undefined ? <strong>#{entry.prNumber}</strong> : null}
                {entry.prNumber !== undefined ? " · " : null}
                {entry.wouldHaveAction}: {entry.wouldHaveDetail}
              </span>
              <span className="factory-context">
                {entry.agreed === true ? "Agreed" : entry.agreed === false ? "Diverged" : "Pending"}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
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
