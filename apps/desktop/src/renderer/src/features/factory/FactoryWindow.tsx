import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type {
  FactoryAutopilotCommand,
  FactoryAutopilotMode,
  FactoryAutopilotProjectSnapshot,
  FactoryAutopilotSyncPrInput,
  FactoryWalkthroughQueueId,
  FactoryWalkthroughReviewTiming,
} from "@pwragent/shared/factory-autopilot";
import {
  FACTORY_WALKTHROUGH_QUEUES,
  FACTORY_WALKTHROUGH_QUEUE_META,
  normalizeFactoryPrUrl,
  partitionWalkthroughQueues,
} from "@pwragent/shared/factory-walkthrough";
import type {
  FactoryProjectOption, FactoryProjectProjection, FactoryProjectReadRequest,
  FactoryEvidenceSnapshot,
} from "@pwragent/shared/factory-projection";
import { setConfiguredWorktreeFolder } from "@pwragent/shared/worktree-paths";
import { SignalCount } from "../../components/SignalCount";
import { useDesktopApi, type DesktopApi } from "../../lib/desktop-api";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { BrandLockup } from "../chrome/BrandLockup";
import { FactoryDecisionInbox, filterProjectDecisionTodos, type SharedFactoryTodos } from "./FactoryDecisionInbox";
import { FactoryDecisionDrawer } from "./FactoryDecisionDrawer";
import { formatFullTimestamp, formatRelativeTime } from "../navigation/thread-time";
import { FactoryObservationTime } from "./FactoryObservationTime";
import { factoryTaskStarter } from "./factory-start-task";
import { onFactoryHandoffsChanged, readFactoryHandoffs, sameFactoryProjectKey } from "./factory-handoffs";
import { FactoryProjectBrief } from "./FactoryProjectBrief";
import { FactoryPreparation, boardPreparationItems } from "./FactoryPreparation";
import type { SubmitPreparation } from "./prepare-for-merge";
import { FactoryPolicyPanel } from "./FactoryPolicyPanel";
import { FactoryWalkthroughPanel } from "./FactoryWalkthroughPanel";
import { FactoryBranchForm, FactoryProjectBar, type AddProjectState } from "./FactoryProjectForm";
import { FactoryKanbanView } from "./FactoryKanbanView";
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
  const [listError, setListError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [listing, setListing] = useState(true);
  const [titlebarSnapshot, setTitlebarSnapshot] = useState<FactoryAutopilotProjectSnapshot>();
  const [showPolicy, setShowPolicy] = useState(false);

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

  const [added, setAdded] = useState<string>();
  const adding = useAddProject((key) => {
    recordFactoryRecent(key);
    setAdded(key);
    refreshProjects();
  });

  const mode = titlebarSnapshot?.policy.autopilot.mode;

  return (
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
              onClick={() => setShowPolicy((value) => !value)}
            >
              <span className="factory-mode-dot" aria-hidden="true" />
              Autopilot · {MODE_LABELS[mode]}
            </button>
          </div>
        ) : null}
      </header>
      {!list || !api?.readFactoryProject || !api.openFactoryThread ? (
        <p className="factory-initial" role="status">Factory is unavailable in this window.</p>
      ) : projects?.length ? (
        <FactoryBoard
          projects={projects}
          read={api.readFactoryProject}
          submit={api.submitThreadReply}
          autopilot={api.factoryAutopilot}
          openThread={api.openFactoryThread}
          listError={listError}
          adding={adding}
          added={added}
          showPolicy={showPolicy}
          onTogglePolicy={setShowPolicy}
          onAutopilotSnapshot={setTitlebarSnapshot}
        />
      ) : projects || listError ? (
        <FirstRun listError={listError} listing={listing} adding={adding} onRetry={refreshProjects} />
      ) : (
        <p className="factory-initial" role="status">Loading registered projects…</p>
      )}
    </main>
  );
}

/** Registers a folder through the composer's dialog. The main process validates it. */
function useAddProject(onAdded: (key: string) => void): AddProjectState | undefined {
  const api = useDesktopApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const pick = api?.pickDirectoryFromDisk;
  const register = api?.registerDirectoryFromDisk;
  const add = useCallback(() => {
    if (!pick || !register) return;
    setBusy(true);
    setError(undefined);
    void (async () => {
      try {
        const picked = await pick();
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
  return pick && register ? { add, busy, error } : undefined;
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
const INVENTORY_RETURN_REFRESH_MS = 15 * 60_000;

function shouldRefreshOnReturn(lastVisit: number | undefined): boolean {
  return lastVisit !== undefined && Date.now() - lastVisit >= INVENTORY_RETURN_REFRESH_MS;
}
type Filter = (typeof FILTERS)[number];

type Selection = { key: string; number?: number; repositoryId?: string };

function FactoryBoard(props: {
  projects: FactoryProjectOption[];
  read: (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
  submit?: SubmitPreparation;
  autopilot?: (request: FactoryAutopilotCommand) => Promise<unknown>;
  openThread: (reference: string) => Promise<void>;
  listError: boolean;
  adding?: AddProjectState;
  /** A project the operator just added, to select once it is listed. */
  added?: string;
  showPolicy: boolean;
  onTogglePolicy: (show: boolean) => void;
  onAutopilotSnapshot: (snapshot: FactoryAutopilotProjectSnapshot | undefined) => void;
}) {
  const api = useDesktopApi();
  const reads = useFactoryReads(props.read);
  const { error, pending, readPr, readScope } = reads;
  const [recents, setRecents] = useState(readFactoryRecents);
  // Opens on the project last read here, so the board is never a blank form.
  const [projectKey, setProjectKey] = useState(() => props.projects.find((project) => project.key === props.added)?.key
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
  const [handoffs, setHandoffs] = useState(readFactoryHandoffs);
  const [openDecisionCount, setOpenDecisionCount] = useState(0);
  const activeProjectKeyRef = useRef(projectKey);
  activeProjectKeyRef.current = projectKey;
  const project = props.projects.find((candidate) => candidate.key === projectKey);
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

  useEffect(() => {
    onAutopilotSnapshot(matchedAutopilotSnapshot);
  }, [matchedAutopilotSnapshot, onAutopilotSnapshot]);

  // Load read-only Autopilot policy & runs when a project is selected or refreshed.
  useEffect(() => {
    if (!autopilot || !projectKey) {
      setAutopilotSnapshot(undefined);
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
        setAutopilotError(undefined);
      },
      () => {
        if (!active || activeProjectKeyRef.current !== requestedKey) return;
        setAutopilotSnapshot(undefined);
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
  const handled = useRef(props.added);
  useEffect(() => {
    const next = props.projects.find((project) => project.key === props.added);
    if (!next || handled.current === next.key) return;
    handled.current = next.key;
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

  useEffect(() => onFactoryHandoffsChanged(() => setHandoffs(readFactoryHandoffs())), []);

  const listThreadTodos = api?.listThreadTodos;
  const onThreadTodosChanged = api?.onThreadTodosChanged;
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

  const projectHandoffs = useMemo(
    () => (projectKey ? handoffs.filter((item) => sameFactoryProjectKey(item.projectKey, projectKey)) : []),
    [handoffs, projectKey],
  );
  const preparedPrUrls = useMemo(
    () => new Set(
      projectHandoffs
        .filter((item) => item.prUrl)
        .map((item) => normalizeFactoryPrUrl(item.prUrl) ?? item.prUrl.toLowerCase()),
    ),
    [projectHandoffs],
  );

  const projectHandoffsRef = useRef(projectHandoffs);
  projectHandoffsRef.current = projectHandoffs;
  type TodosListResult = Awaited<ReturnType<NonNullable<DesktopApi["listThreadTodos"]>>>;
  const [rawOpenTodos, setRawOpenTodos] = useState<TodosListResult["todos"]>();
  const [todoMergeMethods, setTodoMergeMethods] = useState<TodosListResult["mergeMethods"]>();
  const [todosLoadError, setTodosLoadError] = useState("");
  const todosRequestSeqRef = useRef(0);
  const todosScheduledRef = useRef(false);
  const refreshTodosNowRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (!listThreadTodos || !projectKey) {
      setRawOpenTodos(undefined);
      setTodoMergeMethods(undefined);
      setTodosLoadError("");
      refreshTodosNowRef.current = () => {};
      return;
    }
    let active = true;
    const requestedKey = projectKey;
    const runFetch = () => {
      const seq = ++todosRequestSeqRef.current;
      void listThreadTodos({ status: "open" }).then((result) => {
        if (!active || activeProjectKeyRef.current !== requestedKey || todosRequestSeqRef.current !== seq) return;
        setRawOpenTodos(result.todos);
        setTodoMergeMethods(result.mergeMethods);
        setTodosLoadError(result.errors?.join(" · ") ?? "");
      }, (cause: unknown) => {
        if (!active || activeProjectKeyRef.current !== requestedKey || todosRequestSeqRef.current !== seq) return;
        const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
        setTodosLoadError(message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim()
          || "Could not load project to-dos.");
      });
    };
    const scheduleRefresh = () => {
      if (todosScheduledRef.current) return;
      todosScheduledRef.current = true;
      queueMicrotask(() => {
        todosScheduledRef.current = false;
        if (active && activeProjectKeyRef.current === requestedKey) runFetch();
      });
    };
    refreshTodosNowRef.current = runFetch;
    runFetch();
    const dispose = onThreadTodosChanged?.(scheduleRefresh);
    window.addEventListener("focus", scheduleRefresh);
    return () => {
      active = false;
      todosScheduledRef.current = false;
      refreshTodosNowRef.current = () => {};
      dispose?.();
      window.removeEventListener("focus", scheduleRefresh);
    };
  }, [listThreadTodos, onThreadTodosChanged, projectKey]);

  const sharedTodos = useMemo<SharedFactoryTodos>(
    () => ({
      todos: rawOpenTodos,
      mergeMethods: todoMergeMethods,
      loadError: todosLoadError,
      refresh: () => refreshTodosNowRef.current(),
    }),
    [rawOpenTodos, todoMergeMethods, todosLoadError],
  );

  useEffect(() => {
    if (!projectKey || !rawOpenTodos) {
      setOpenDecisionCount(0);
      return;
    }
    void worktreeFolderRevision;
    const matched = filterProjectDecisionTodos(rawOpenTodos, projectKey, projectHandoffsRef.current);
    setOpenDecisionCount(matched?.length ?? 0);
  }, [projectHandoffs, projectKey, rawOpenTodos, worktreeFolderRevision]);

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
  const canStart = Boolean(api?.getNavigationLaunchpadConfig && api.materializeDirectoryLaunchpad);
  const preparationItems = useMemo(() => task === "prepare" ? boardPreparationItems(rows, canStart, projectKey) : [], [rows, task, canStart, projectKey]);
  const walkthroughPartition = useMemo(
    () => partitionWalkthroughQueues(rows.map(rowToWalkthroughCandidate), { now: Date.now(), passedKeys }),
    [rows, passedKeys],
  );
  const repositoryId = board?.inventory?.repository.id;
  const requestedNumber = selection?.repositoryId === repositoryId ? selection?.number : undefined;
  const selected = selection && rows.find((row) => row.key === selection.key
    || (requestedNumber !== undefined && row.pr?.number === requestedNumber));
  useEffect(() => {
    if (!selection || requestedNumber === undefined || !online || pending
      || attempted.current === selection || board?.details.has(requestedNumber)) return;
    // One read at a time. If the operator changed rows during an earlier read,
    // start only the current selection when the owner becomes available.
    attempted.current = selection;
    void readPr(requestedNumber, false);
  }, [board?.details, online, pending, readPr, requestedNumber, selection]);
  const prNumber = selected?.pr?.number;
  const detail = prNumber === undefined ? undefined : board?.details.get(prNumber);
  const workItem = selected?.branch?.workItem;
  const trackedPr = !selected?.pr && workItem?.provider === "github" && workItem.kind === "pull_request"
    ? workItem : undefined;
  const trackedDetail = trackedPr && trackedPr.repositoryId === repositoryId
    ? board?.details.get(trackedPr.number) : undefined;
  const open = Boolean(selected) && !props.showPolicy;
  const policyMode = matchedAutopilotSnapshot?.policy.autopilot.mode;
  const setupSemiAuto = policyMode === "off" || policyMode === "observe" ? () => props.onTogglePolicy(true) : undefined;
  useDismissableLayer({ open, onDismiss: close, surfaceRef: drawerRef });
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

  return (
    <div className="factory-screen" data-drawer={open}>
      <header className="factory-heading">
        <div className="factory-heading-main">
          <div className="factory-heading-row">
            <h1>{!props.showPolicy && task ? { prepare: "Prepare pull requests", brief: "New project brief", decisions: "Project to-dos" }[task] : "Factory board"}</h1>
            {task && !props.showPolicy ? (
              <button type="button" className="button button--secondary" onClick={() => setTask(undefined)}>Back to board</button>
            ) : !props.showPolicy ? (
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
              </div>
            ) : null}
          </div>
          <FactoryProjectBar projects={props.projects} selected={project} recents={recents} busy={pending}
            confirmed={board?.scope.projectKey === projectKey ? board?.repository : undefined}
            online={online}
            adding={props.adding}
            onSelect={selectProject}
            onRefresh={() => {
              syncedInventoryAt.current = undefined;
              setAutopilotRefreshNonce((n) => n + 1);
              if (scope) void readScope(scope, undefined, true);
            }} />
        </div>
        {board?.inventory ? (
          <FactoryObservationTime label="Pull request inventory observed" value={board.inventory.authority.observedAt} />
        ) : null}
      </header>
      {props.listError ? <p className="factory-banner" role="alert">Could not load registered projects.</p> : null}
      {!online ? <p className="factory-banner">Network offline. Local branch evidence is still available.</p> : null}
      {error ? <p className="factory-banner" role="alert">{error}{board ? " Showing last confirmed evidence." : ""}</p> : null}
      {autopilotError ? <p className="factory-banner" role="alert">{autopilotError}</p> : null}
      {autopilotNotice ? <p className="factory-banner" role="status">{autopilotNotice}</p> : null}
      {pending ? <p className="factory-banner" role="status">Reading Factory evidence…</p> : null}

      {props.showPolicy ? (
        matchedAutopilotSnapshot ? (
          <FactoryPolicyPanel
            origin={project?.origin}
            project={project}
            api={api ?? undefined}
            snapshot={matchedAutopilotSnapshot}
            onOpenDecisions={api?.listThreadTodos
              ? () => {
                  setWalkthroughQueue(undefined);
                  setSelection(undefined);
                  props.onTogglePolicy(false);
                  setTask("decisions");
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
            onSelectQueue={setWalkthroughQueue}
            onBack={() => {
              setWalkthroughQueue(undefined);
              setAutopilotNotice(undefined);
            }}
            onPass={(key) => {
              setPassedKeys((prev) => {
                const next = new Set(prev);
                next.add(key);
                return next;
              });
            }}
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
          {selected ? (
            <FactoryDecisionDrawer key={selection?.key} row={selected}
              evidence={detail?.evidence ?? (selected.branch ? board?.branch?.linked : undefined)} expected={detail?.expected}
              change={detail?.change}
              checks={detail?.checks} unavailable={detail?.unavailable ?? trackedDetail?.unavailable}
              observedAt={detail?.observedAt}
              trackedNumber={trackedPr?.number}
              busy={pending} autopilotBusy={autopilotBusy} online={online} canCompare={!!board?.branch && !!selected.pr && !selected.branch}
              drawerRef={drawerRef} titleRef={titleRef} onClose={close}
              openThread={props.openThread}
              projectKey={projectKey}
              submitPreparation={props.submit}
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
            {project && api ? (
              <>
                <div className="factory-task-bar" role="group" aria-label="Project actions">
                  {props.submit && board?.scope.projectKey === projectKey && board?.inventory?.pullRequests.length ? (
                    <button
                      type="button"
                      className={task === "prepare" || !task ? "button button--primary" : "button button--secondary"}
                      aria-expanded={task === "prepare"}
                      onClick={() => toggleTask("prepare")}
                    >
                      Prepare pull requests
                    </button>
                  ) : null}
                  {api.listThreadTodos ? (
                    <button
                      type="button"
                      className={task === "decisions" ? "button button--primary" : "button button--secondary"}
                      data-hot={openDecisionCount > 0 && task !== "decisions" ? "true" : undefined}
                      aria-expanded={task === "decisions"}
                      onClick={() => toggleTask("decisions")}
                    >
                      Project to-dos
                      {openDecisionCount > 0 ? <>{" "}<span className="factory-filter-count">{openDecisionCount}</span></> : null}
                    </button>
                  ) : null}
                  {canStart && props.submit ? (
                    <button
                      type="button"
                      className={task === "brief" ? "button button--primary" : "button button--secondary"}
                      aria-expanded={task === "brief"}
                      onClick={() => toggleTask("brief")}
                    >
                      Start a project brief
                    </button>
                  ) : null}
                  {setupSemiAuto ? (
                    <button type="button" className="button button--secondary" onClick={setupSemiAuto}>Set up semi-auto</button>
                  ) : null}
                </div>
                {props.submit && board?.scope.projectKey === projectKey && board?.inventory ? (
                  <div hidden={task !== "prepare"}>
                    <FactoryPreparation
                      key={project.key}
                      items={preparationItems}
                      submit={props.submit}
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
                    rows={rows}
                    worktreeFolderRevision={worktreeFolderRevision}
                    sharedTodos={sharedTodos}
                    list={api.listThreadTodos}
                    runAction={api.runThreadTodoAction}
                    resolveTodo={api.resolveThreadTodo}
                    onTodosChanged={api.onThreadTodosChanged}
                    onCountChange={setOpenDecisionCount}
                    openThread={props.openThread}
                  />
                ) : null}
                <div hidden={task !== "brief"}>
                  <FactoryProjectBrief
                    key={project.key}
                    project={project}
                    api={api}
                    onOpenDecisions={api.listThreadTodos ? () => setTask("decisions") : undefined}
                  />
                </div>
              </>
            ) : null}

            {board?.inventory?.truncated && (!task || task === "prepare") ? <p className="factory-queue-note">Showing the newest {board.inventory.pullRequests.length} open pull requests.</p> : null}
            {board?.branch && !board.inventory && !task ? <p className="factory-queue-note">Local evidence · pull requests have yet to be read.</p> : null}
            {task ? null : board && !rows.length ? (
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
                    onSelect={select}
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
          {selected ? (
            <FactoryDecisionDrawer key={selection?.key} row={selected}
              evidence={detail?.evidence ?? (selected.branch ? board?.branch?.linked : undefined)} expected={detail?.expected}
              change={detail?.change}
              checks={detail?.checks} unavailable={detail?.unavailable ?? trackedDetail?.unavailable}
              observedAt={detail?.observedAt}
              trackedNumber={trackedPr?.number}
              busy={pending} autopilotBusy={autopilotBusy} online={online} canCompare={!!board?.branch && !!selected.pr && !selected.branch}
              drawerRef={drawerRef} titleRef={titleRef} onClose={close}
              openThread={props.openThread}
              projectKey={projectKey}
              submitPreparation={props.submit}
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

  function toggleTask(next: NonNullable<typeof task>) {
    setSelection(undefined);
    setTask(task === next ? undefined : next);
  }

  function selectProject(next: FactoryProjectOption) {
    setProjectKey(next.key);
    setTask(undefined);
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
          <li key={row.key}>
            <button className="factory-row" type="button" aria-expanded={props.selectedKey === row.key}
              aria-controls={props.selectedKey === row.key ? "factory-drawer" : undefined}
              data-row-key={row.key} data-pr-number={row.pr?.number}
              onClick={() => props.onSelect(row)}>
              <span className="factory-row-text">
                <strong>{row.title}</strong>{" "}
                <span className="factory-context">{row.context}</span>
              </span>{" "}
              <RowActivity row={row} />
              <span className="factory-row-status">
                <FactoryTrackView track={factoryTrack(row)} />{" "}
                {row.role ? (
                  <span className="factory-role-chip">
                    <span className="factory-role-dot" aria-hidden="true" />
                    {row.role}
                  </span>
                ) : null}
                <span className="factory-row-reason">{row.reason}</span>
              </span>
            </button>
          </li>
        ))}</ul>
      ) : <p className="factory-lane-empty">No outcomes</p>}
    </section>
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

  if (isEdge || viewMode === "list") {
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
