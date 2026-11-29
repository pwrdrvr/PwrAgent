import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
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
import { FactoryBranchForm, FactoryProjectBar, type AddProjectState } from "./FactoryProjectForm";
import { FactoryTrackView } from "./FactoryTrackView";
import { readFactoryRecents, recordFactoryRecent } from "./factory-recents";
import { FACTORY_LANES, factoryRows, factoryTrack, type FactoryLane, type FactoryRow } from "./factory-board";
import { useFactoryReads } from "./useFactoryReads";
import "./factory.css";

export function FactoryWindow() {
  const api = useDesktopApi();
  const list = api?.listFactoryProjects;
  const [projects, setProjects] = useState<FactoryProjectOption[]>();
  const [listError, setListError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [listing, setListing] = useState(true);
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

  return (
    <main className="document-window factory-window" aria-label="Factory">
      <header className="activity-titlebar">
        <BrandLockup variant="activity-titlebar" />
        <div className="activity-titlebar__breadcrumb">
          <span className="activity-titlebar__eyebrow">Factory</span>
        </div>
      </header>
      {!list || !api?.readFactoryProject || !api.openFactoryThread ? (
        <p className="factory-initial" role="status">Factory is unavailable in this window.</p>
      ) : projects?.length ? (
        <FactoryBoard projects={projects} read={api.readFactoryProject} openThread={api.openFactoryThread}
          listError={listError} adding={adding} added={added} />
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
        <li><span><strong>Factory reads its open pull requests.</strong> Checks and reviews sort each one into Needs you, Now, Next or Paused.</span></li>
        <li><span><strong>Open a row</strong> to see what blocks it, its landing risk and the evidence at its current head.</span></li>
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
  openThread: (reference: string) => Promise<void>;
  listError: boolean;
  adding?: AddProjectState;
  /** A project the operator just added, to select once it is listed. */
  added?: string;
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
  const evidence = new Map<number, FactoryEvidenceSnapshot>();
  for (const [number, info] of board?.details ?? []) {
    if (info.evidence) evidence.set(number, info.evidence);
  }
  const rows = factoryRows(board?.inventory, board?.branch, evidence);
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
  const open = Boolean(selected);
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
              if (scope) void readScope(scope, undefined, true);
            }} />
        </div>
        {board?.inventory ? (
          <FactoryObservationTime label="Pull request inventory observed" value={board.inventory.authority.observedAt} />
        ) : null}
      </header>
      {scope ? (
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
      {pending ? <p className="factory-banner" role="status">Reading Factory evidence…</p> : null}
      <div className="factory-workspace">
        <section className="factory-queue" aria-label="Outcomes" tabIndex={-1} ref={queueRef} onKeyDown={moveRowFocus}>
          {board?.inventory?.truncated ? <p className="factory-queue-note">Showing the newest {board.inventory.pullRequests.length} open pull requests.</p> : null}
          {board?.branch && !board.inventory ? <p className="factory-queue-note">Local evidence · pull requests have yet to be read.</p> : null}
          {board && !rows.length ? (
            <div className="factory-empty">
              <h2>No open pull requests</h2>
              <p>Open a pull request on {board.repository.owner}/{board.repository.name} and refresh, or read a local branch.</p>
              <dl className="factory-teach">
                <div><dt>Needs you</dt><dd>Failed checks, requested changes and moved heads</dd></div>
                <div><dt>Now</dt><dd>Checks running</dd></div>
                <div><dt>Next</dt><dd>Waiting for clearance before landing</dd></div>
                <div><dt>Paused</dt><dd>Drafts, closed pull requests and heads from forks</dd></div>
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
            busy={pending} online={online} canCompare={!!board?.branch && !!selected.pr && !selected.branch}
            drawerRef={drawerRef} titleRef={titleRef} onClose={close}
            openThread={props.openThread}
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
    </div>
  );

  function selectProject(next: FactoryProjectOption) {
    setProjectKey(next.key);
    setRecents(recordFactoryRecent(next.key));
    setSelection(undefined);
    setFilter("All");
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
