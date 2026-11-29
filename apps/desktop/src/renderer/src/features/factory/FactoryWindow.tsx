import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type {
  FactoryAutopilotCommand,
  FactoryAutopilotMode,
  FactoryAutopilotProjectSnapshot,
  FactoryAutopilotSyncPrInput,
} from "@pwragent/shared/factory-autopilot";
import type {
  FactoryProjectOption, FactoryProjectProjection, FactoryProjectReadRequest,
  FactoryEvidenceSnapshot,
} from "@pwragent/shared/factory-projection";
import { SignalCount } from "../../components/SignalCount";
import { useDesktopApi } from "../../lib/desktop-api";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { BrandLockup } from "../chrome/BrandLockup";
import { FactoryDecisionDrawer } from "./FactoryDecisionDrawer";
import { formatFullTimestamp, formatRelativeTime } from "../navigation/thread-time";
import { FactoryObservationTime } from "./FactoryObservationTime";
import { FactoryPolicyPanel } from "./FactoryPolicyPanel";
import { FactoryBranchForm, FactoryProjectBar, type AddProjectState } from "./FactoryProjectForm";
import { FactoryTrackView } from "./FactoryTrackView";
import { readFactoryRecents, recordFactoryRecent } from "./factory-recents";
import { FACTORY_LANES, factoryRows, factoryTrack, type FactoryLane, type FactoryRow } from "./factory-board";
import { useFactoryReads } from "./useFactoryReads";
import "./factory.css";

const MODE_LABELS: Record<FactoryAutopilotMode, string> = {
  off: "Off",
  observe: "Observe",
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
type Filter = (typeof FILTERS)[number];

type Selection = { key: string; number?: number; repositoryId?: string };

function FactoryBoard(props: {
  projects: FactoryProjectOption[];
  read: (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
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
  const reads = useFactoryReads(props.read);
  const { error, pending, readPr, readScope } = reads;
  const [recents, setRecents] = useState(readFactoryRecents);
  // Opens on the project last read here, so the board is never a blank form.
  const [projectKey, setProjectKey] = useState(() => props.projects.find((project) => project.key === props.added)?.key
    ?? [...recents].sort((left, right) => right[1] - left[1])
      .map(([key]) => props.projects.find((project) => project.key === key && project.origin))
      .find(Boolean)?.key);
  const [filter, setFilter] = useState<Filter>("All");
  const [autopilotSnapshot, setAutopilotSnapshot] = useState<FactoryAutopilotProjectSnapshot>();
  const [autopilotBusy, setAutopilotBusy] = useState(false);
  const [autopilotError, setAutopilotError] = useState<string>();
  const [autopilotRefreshNonce, setAutopilotRefreshNonce] = useState(0);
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
    void readScope(scope);
  }, [online, readScope, scope]);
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
    const reread = () => { void readScope(scope); };
    window.addEventListener("focus", reread);
    return () => window.removeEventListener("focus", reread);
  }, [board, online, readScope, scope]);

  const runsForProject = autopilotSnapshot && projectKey && autopilotSnapshot.projectKey === projectKey
    ? autopilotSnapshot.runs
    : [];
  const evidence = new Map<number, FactoryEvidenceSnapshot>();
  for (const [number, info] of board?.details ?? []) {
    if (info.evidence) evidence.set(number, info.evidence);
  }
  const rows = factoryRows(board?.inventory, board?.branch, evidence, runsForProject);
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

  const runAutopilotAction = useCallback(async (cmd: FactoryAutopilotCommand) => {
    if (!autopilot || !projectKey) return;
    const requestedKey = projectKey;
    setAutopilotBusy(true);
    setAutopilotError(undefined);
    try {
      await autopilot(cmd);
      const next = await autopilot({
        action: "snapshot",
        projectKey: requestedKey,
        repository: projectOriginRepo,
      });
      if (activeProjectKeyRef.current === requestedKey) {
        setAutopilotSnapshot(next as FactoryAutopilotProjectSnapshot);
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
        <div>
          <h1>Factory board</h1>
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
      {scope && !props.showPolicy ? (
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

      {props.listError ? <p className="factory-banner" role="alert">Could not load registered projects.</p> : null}
      {!online ? <p className="factory-banner">Network offline. Local branch evidence is still available.</p> : null}
      {error ? <p className="factory-banner" role="alert">{error}{board ? " Showing last confirmed evidence." : ""}</p> : null}
      {autopilotError ? <p className="factory-banner" role="alert">{autopilotError}</p> : null}
      {pending ? <p className="factory-banner" role="status">Reading Factory evidence…</p> : null}

      {props.showPolicy ? (
        matchedAutopilotSnapshot ? (
          <FactoryPolicyPanel snapshot={matchedAutopilotSnapshot} onBack={() => props.onTogglePolicy(false)} />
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
      ) : (
        <div className="factory-workspace">
          <section className="factory-queue" aria-label="Outcomes" tabIndex={-1} ref={queueRef} onKeyDown={moveRowFocus}>
            {board?.inventory?.truncated ? <p className="factory-queue-note">Showing the newest {board.inventory.pullRequests.length} open pull requests.</p> : null}
            {board?.branch && !board.inventory ? <p className="factory-queue-note">Local evidence · pull requests have yet to be read.</p> : null}
            {board && !rows.length ? (
              <div className="factory-empty">
                <h2>No open pull requests</h2>
                <p>Open a pull request on {board.repository.owner}/{board.repository.name} and refresh, or read a local branch.</p>
                <dl className="factory-teach">
                  <div><dt>Needs you</dt><dd>Decisions, failed checks, requested changes and approval gates</dd></div>
                  <div><dt>Agents working</dt><dd>Active builders, verifiers, reviewers and running checks</dd></div>
                  <div><dt>Waiting</dt><dd>Queued for clearance, paused runs, drafts and merge queue</dd></div>
                  <div><dt>Intake</dt><dd>Issues and alerts waiting for triage</dd></div>
                </dl>
              </div>
            ) : rows.length ? (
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

  function selectProject(next: FactoryProjectOption) {
    setProjectKey(next.key);
    setAutopilotSnapshot(undefined);
    setAutopilotError(undefined);
    syncedInventoryAt.current = undefined;
    setRecents(recordFactoryRecent(next.key));
    setSelection(undefined);
    setFilter("All");
    props.onTogglePolicy(false);
    if (next.origin && navigator.onLine) {
      opened.current = true;
      void readScope({ projectKey: next.key, repository: next.origin.repository });
    }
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

function moveRowFocus(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "Home" && event.key !== "End") return;
  const targets = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-row-key]"));
  const current = targets.findIndex((target) => target === event.target);
  if (current === -1) return;
  const next = event.key === "Home" ? 0 : event.key === "End" ? targets.length - 1
    : Math.max(0, Math.min(targets.length - 1, current + (event.key === "ArrowUp" ? -1 : 1)));
  event.preventDefault();
  targets[next]?.focus();
}
