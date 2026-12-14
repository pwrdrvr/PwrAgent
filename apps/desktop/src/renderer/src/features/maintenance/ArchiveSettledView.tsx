import { useCallback, useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadMaintenanceRunItem } from "@pwragent/shared/thread-maintenance";
import { PendingSpinner } from "../../components/PendingSpinner";
import { Select } from "../../components/Select";
import { CloseIcon, MinimizeIcon } from "../../icons";
import { archiveCleanupSlotRows } from "../../lib/archive-cleanup-notice";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { useFederationErrorText } from "../../lib/federation-display-label";
import { threadSummaryIdentityKey } from "../../lib/federated-thread-events";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { ArchiveCleanupProgressBody } from "../notifications/ArchiveCleanupProgressBody";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  type ArchiveSettledAgeOptionId,
} from "../navigation/archive-settled";
import type { ArchiveSettledDirectory } from "../navigation/ArchiveSettledMenu";
import { formatRelativeTime } from "../navigation/thread-time";
import {
  ARCHIVE_OUTCOME_LABELS,
  archiveSettledRunText,
  groupOutcomes,
  outcomeAsMaintenanceItem,
  type ArchiveSettledOutcome,
  type ArchiveSettledOutcomeGroup,
  type ArchiveSettledRunView,
} from "./archive-settled-run";
import { itemAfterUnlockAndRemove, offersUnlockAndRemove, outcomeText } from "./thread-maintenance-run-items";
import type { ThreadMaintenanceSessionStatus } from "./thread-maintenance-session";
import {
  selectedTotals,
  type ArchiveSettledCleanup,
  type ArchiveSettledController,
  type ArchiveSettledProjectPlan,
  type ArchiveSettledScope,
} from "./useArchiveSettledRun";

export type { ArchiveSettledCleanup } from "./useArchiveSettledRun";

const AGE_SELECT_OPTIONS = ARCHIVE_SETTLED_AGE_OPTIONS.map((option) => ({
  value: option.id,
  label: option.days !== undefined ? `${option.days} ${option.days === 1 ? "day" : "days"}` : "Any age",
}));

const ALL_PROJECTS = "all-projects:";

/** Root rows a project shows in the full review before "Show all". */
const PROJECT_ROWS = 3;

/** Rows an open outcome group draws. */
const OUTCOME_ROWS = 100;

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

function ageText(id: ArchiveSettledAgeOptionId): string {
  const option = ARCHIVE_SETTLED_AGE_OPTIONS.find((candidate) => candidate.id === id)!;
  return option.days !== undefined ? `settled for at least ${plural(option.days, "day")}` : "any settled thread";
}

function scopeLabel(scope: ArchiveSettledScope): string {
  return scope.project ? scope.project.label : "All projects";
}

/** The run's place in the session, for the minimized notice. */
export function archiveSettledStatus(controller: ArchiveSettledController): ThreadMaintenanceSessionStatus {
  const { state } = controller;
  switch (state.phase) {
    case "idle":
      return { phase: "plan", settled: true };
    case "finding":
      return { phase: "scanning", settled: true };
    case "review": {
      const totals = selectedTotals(state.projects, state.selected);
      return { phase: "threads", detail: `${totals.threads} found`, settled: true };
    }
    case "running": {
      const { archived, total, finished, unconfirmed } = state.run;
      if (!finished) return { phase: "running", detail: `${archived} / ${total}`, settled: true };
      const detail = unconfirmed ? `${archived} confirmed · ${unconfirmed} unconfirmed` : `${archived} archived`;
      return { phase: "finished", detail, settled: true };
    }
  }
}

/** The run's counts, said once for the dialog, the notice and Copy. */
export function archiveSettledCounts(run: ArchiveSettledRunView): { status: string; message: string } {
  const kept = run.kept;
  const parts = [
    ...(!run.archivingDone ? [`${run.cleaned.toLocaleString()} cleaned up`]
      : run.archived ? [`${run.cleaned.toLocaleString()} of ${run.archived.toLocaleString()} cleaned up`] : []),
    ...(kept ? [`${kept} kept`] : []),
    ...(run.unreported ? [`${plural(run.unreported, "cleanup result")} not received`] : []),
    ...(run.unconfirmed ? [`${run.unconfirmed} unconfirmed`] : []),
    ...(run.failed ? [`${run.failed} not archived`] : []),
    ...(run.notArchived ? [`${run.notArchived} stayed in Settled`] : []),
  ];
  const status = run.unconfirmed
    ? `${run.archived.toLocaleString()} of ${run.total.toLocaleString()} confirmed`
    : `${run.archived.toLocaleString()} of ${run.total.toLocaleString()} archived`;
  return { status, message: parts.join(" · ") };
}

export type ArchiveSettledViewParts = {
  title: string;
  subtitle: string;
  chip?: string;
  body: ReactNode;
  foot: ReactNode;
  /** Closing would leave a run archiving with nowhere to see it. */
  closeMinimizes: boolean;
};

/**
 * Archive Settled inside Thread Maintenance. Compact is what the sidebar
 * opens for one project; full is the dialog's Settled threads tab. Both read
 * the same App-owned run, so either can be closed, minimized or switched
 * without losing it.
 */
export function useArchiveSettledView(props: {
  controller: ArchiveSettledController;
  compact: boolean;
  directories: readonly ArchiveSettledDirectory[];
  defaultProject?: ArchiveSettledDirectory;
  cleanup?: ArchiveSettledCleanup;
  desktopApi?: Pick<DesktopApi, "removeLockedThreadWorktrees">;
  onClose: () => void;
  onMinimize?: () => void;
  onExpand?: () => void;
  onOpenThread?: (thread: { backend: string; threadId: string }) => void;
}): ArchiveSettledViewParts {
  const { controller, compact } = props;
  const { state } = controller;
  const [planAge, setPlanAge] = useState<ArchiveSettledAgeOptionId>("3d");
  const [planProject, setPlanProject] = useState<string>(props.defaultProject?.key ?? ALL_PROJECTS);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const unlock = useArchiveSettledUnlock(
    state.phase === "running" ? state.run : undefined,
    props.desktopApi,
    controller.startUnlock,
    controller.recordUnlock,
  );
  const toggleExpanded = (key: string) => setExpanded((current) => {
    const next = new Set(current);
    if (!next.delete(key)) next.add(key);
    return next;
  });

  const scopeFor = (age: ArchiveSettledAgeOptionId, projectKey: string): ArchiveSettledScope => {
    const option = ARCHIVE_SETTLED_AGE_OPTIONS.find((candidate) => candidate.id === age)!;
    const project = projectKey === ALL_PROJECTS ? undefined
      : props.directories.find((directory) => directory.key === projectKey) ?? props.defaultProject;
    return project ? { option, directories: [project], project } : { option, directories: props.directories };
  };

  const ageControl = (value: ArchiveSettledAgeOptionId, disabled: boolean, onChange: (age: ArchiveSettledAgeOptionId) => void) => (
    <label className="archive-settled__control">
      <span>Settled for at least</span>
      <Select aria-label="Settled for at least" className="settings-input select-trigger thread-maintenance__select"
        disabled={disabled} value={value} options={AGE_SELECT_OPTIONS} onChange={onChange} />
    </label>
  );

  const button = (label: string, onClick: () => void, options: { primary?: boolean; disabled?: boolean } = {}) => (
    <button className={`button ${options.primary ? "button--primary" : "button--ghost"} thread-maintenance__button`} type="button"
      aria-disabled={options.disabled || undefined} onClick={() => { if (!options.disabled) onClick(); }}>{label}</button>
  );

  const close = button("Close", props.onClose);

  if (state.phase === "idle") {
    return {
      title: "Archive settled threads",
      subtitle: "Pick an age and where to look",
      body: (
        <>
          <p className="thread-maintenance__lead">
            Archives threads you settled, oldest first. Pinned, snoozed, running and queued threads stay. A settled
            thread's sub-threads are archived with it, and each worktree is cleaned up afterwards with its changes saved
            to a snapshot first.
          </p>
          <div className="archive-settled__controls">
            {ageControl(planAge, false, setPlanAge)}
            <label className="archive-settled__control">
              <span>in</span>
              <Select aria-label="Projects to search" className="settings-input select-trigger thread-maintenance__select"
                value={planProject}
                options={[{ value: ALL_PROJECTS, label: "All projects" },
                  ...props.directories.map((directory) => ({ value: directory.key, label: directory.label }))]}
                onChange={setPlanProject} />
            </label>
          </div>
          <p className="thread-maintenance__hint">Nothing changes until you review the list and press Archive.</p>
        </>
      ),
      foot: (
        <>
          <span className="thread-maintenance__footnote">Stops once for you</span>
          <span className="thread-maintenance__actions">
            {close}
            {button("Find settled threads", () => controller.find(scopeFor(planAge, planProject)), { primary: true })}
          </span>
        </>
      ),
      closeMinimizes: false,
    };
  }

  if (state.phase === "finding") {
    const { scope } = state;
    return {
      title: "Archive settled threads",
      subtitle: `${scopeLabel(scope)} · ${ageText(scope.option.id)}`,
      body: (
        <div className="archive-settled__finding" role="status">
          <PendingSpinner size="sm" pairing="paired" />
          <span>
            {scope.project
              ? `Finding settled threads in ${scope.project.label}…`
              : `Finding settled threads · ${state.checked} of ${plural(scope.directories.length, "project")}`}
          </span>
        </div>
      ),
      foot: (
        <>
          <span className="thread-maintenance__footnote">Nothing is archived yet</span>
          <span className="thread-maintenance__actions">
            {close}
            {button("Finding…", () => {}, { primary: true, disabled: true })}
          </span>
        </>
      ),
      closeMinimizes: false,
    };
  }

  if (state.phase === "review") {
    const { scope, projects, selected } = state;
    const totals = selectedTotals(projects, selected);
    const one = compact && scope.project ? projects[0] : undefined;
    const refind = (age: ArchiveSettledAgeOptionId) => controller.find({ ...scope, option: ARCHIVE_SETTLED_AGE_OPTIONS.find((option) => option.id === age)! });
    const retry = () => controller.find(scope);
    const hasError = projects.some((project) => Boolean(project.error));
    const archiveLabel = totals.threads ? `Archive ${plural(totals.threads, "thread")}` : "Archive";
    return {
      title: "Archive settled threads",
      subtitle: `${scopeLabel(scope)} · ${ageText(scope.option.id)}`,
      chip: `${totals.threads.toLocaleString()} found`,
      body: (
        <>
          {ageControl(scope.option.id, false, refind)}
          {one || compact ? (
            <SingleProjectReview project={one ?? projects[0]} scope={scope} />
          ) : projects.length === 0 ? (
            <p className="thread-maintenance__lead">No settled threads available to archive.</p>
          ) : (
            projects.map((project) => (
              <ProjectGroup key={project.directory.key} project={project} checked={selected.has(project.directory.key)}
                expanded={expanded.has(project.directory.key)} onToggle={() => controller.toggle(project.directory.key)}
                onExpand={() => toggleExpanded(project.directory.key)} />
            ))
          )}
        </>
      ),
      foot: (
        <>
          <span className="thread-maintenance__footnote">
            {compact && props.onExpand
              ? <button className="button button--ghost thread-maintenance__button" type="button" onClick={props.onExpand}>All projects…</button>
              : <><b>{plural(totals.threads, "thread")}</b>{scope.project ? "" : ` in ${plural(totals.projects, "project")}`}
                {totals.staying ? ` · ${totals.staying} stay in Settled` : ""}</>}
          </span>
          <span className="thread-maintenance__actions">
            {compact ? null : button("Back", controller.reset)}
            {hasError ? button("Try again", retry) : null}
            {button(compact ? "Cancel" : "Close", props.onClose)}
            {button(archiveLabel, controller.start, { primary: true, disabled: totals.threads === 0 })}
          </span>
        </>
      ),
      closeMinimizes: false,
    };
  }

  const { run, scope } = state;
  const counts = archiveSettledCounts(run);
  const archivePercent = run.total ? Math.round((run.processed / run.total) * 100) : 100;
  const cleanupPercent = run.archived ? Math.round(((run.cleaned + run.unreported) / run.archived) * 100) : run.archivingDone ? 100 : 0;
  const rows = props.cleanup && !run.finished
    ? archiveCleanupSlotRows(props.cleanup.progress, { slots: props.cleanup.slots })
    : [undefined, undefined, undefined, undefined];
  const archiving = !run.archivingDone;
  const archiveCount = run.unconfirmed ? run.processed : run.archived;
  const archiveLabel = run.unconfirmed ? "Processed" : "Archived";
  return {
    title: run.finished
      ? run.unconfirmed ? `${plural(run.archived, "archive")} confirmed` : `Archived ${plural(run.archived, "settled thread")}`
      : archiving ? "Archiving settled threads" : "Cleaning up archived worktrees",
    subtitle: `${scopeLabel(scope)} · ${ageText(scope.option.id)}`,
    chip: `${run.archived.toLocaleString()} / ${run.total.toLocaleString()}`,
    body: (
      <div className="archive-settled__run">
        <div className="archive-settled__progress">
          <span className="archive-settled__progress-name">{run.unconfirmed ? "Processed" : "Archive"}</span>
          <span className="archive-settled__progress-count">{`${archiveCount.toLocaleString()} of ${run.total.toLocaleString()}`}</span>
          <span aria-label={`${archiveLabel} ${archiveCount} of ${run.total}`} aria-valuemax={100} aria-valuemin={0} aria-valuenow={archivePercent}
            className="progress-strip__track archive-settled__track" role="progressbar"><i style={{ width: `${archivePercent}%` }} /></span>
          {run.stopRequested && archiving ? <span className="archive-settled__progress-note">Stopping after the thread in progress…</span> : null}
        </div>
        <div className="archive-settled__progress">
          <span className="archive-settled__progress-name">Worktree cleanup</span>
          <span className="archive-settled__progress-count">{`${run.cleaned.toLocaleString()} of ${run.archived.toLocaleString()}`}</span>
          <div className="archive-settled__cleanup">
            <ArchiveCleanupProgressBody percent={cleanupPercent} label={`Cleaned up ${run.cleaned} of ${run.archived}`}
              rows={rows} minimized={run.finished} />
          </div>
        </div>
        <Outcomes run={run} onOpenThread={props.onOpenThread} unlock={unlock} />
      </div>
    ),
    foot: (
      <>
        <span className="thread-maintenance__footnote">
          {archiving ? "Closing keeps it running." : run.finished ? counts.message : "Cleanup keeps going if you close this."}
        </span>
        <span className="thread-maintenance__actions">
          {archiving
            ? button(run.stopRequested ? "Stopping…" : "Stop", controller.stop, { disabled: run.stopRequested })
            : button("Copy details", () => { void copyText(archiveSettledRunText(run, scopeLabel(scope))); })}
          {archiving && props.onMinimize
            ? button("Minimize", props.onMinimize)
            : button("Done", props.onClose, { primary: true })}
        </span>
      </>
    ),
    closeMinimizes: archiving,
  };
}

function stayingText(count: number): string {
  return `${plural(count, "settled thread")} ${count === 1 ? "stays" : "stay"} in Settled.`;
}

function SingleProjectReview(props: { project?: ArchiveSettledProjectPlan; scope: ArchiveSettledScope }) {
  const errorText = useFederationErrorText();
  const { project, scope } = props;
  const plan = project?.plan;
  const label = scope.project?.label ?? project?.directory.label ?? "this project";
  if (project?.error) return <p className="thread-maintenance__error" role="alert">{errorText(project.error)}</p>;
  if (!plan || plan.totalCount === 0) {
    return (
      <p className="thread-maintenance__lead">
        {`No settled threads to archive in ${label}.`}
        {plan?.skippedCount ? ` ${stayingText(plan.skippedCount)}` : ""}
      </p>
    );
  }
  return (
    <>
      <p className="thread-maintenance__lead">
        Archiving moves these threads out of the sidebar and archives them with their provider.
        {plan.descendantCount ? ` Includes ${plural(plan.descendantCount, "sub-thread")} inside settled trays.` : ""}
        {" "}Worktrees are cleaned up afterwards; changes are saved to a snapshot first.
      </p>
      <ul aria-label="Settled threads to archive" className="archive-settled__list">
        {plan.matchedRoots.map(({ root, descendantCount }) => (
          <li key={threadSummaryIdentityKey(root)} className="archive-settled__item">
            <span className="archive-settled__item-title">{root.title}</span>
            <span className="archive-settled__item-meta">
              {[descendantCount ? `+${descendantCount}` : "", root.settledAt !== undefined ? `settled ${formatRelativeTime(root.settledAt)}` : ""]
                .filter(Boolean).join(" · ")}
            </span>
          </li>
        ))}
      </ul>
      {plan.skippedCount ? (
        <p className="thread-maintenance__hint">
          {stayingText(plan.skippedCount)}
        </p>
      ) : null}
    </>
  );
}

function ProjectGroup(props: {
  project: ArchiveSettledProjectPlan;
  checked: boolean;
  expanded: boolean;
  onToggle: () => void;
  onExpand: () => void;
}) {
  const errorText = useFederationErrorText();
  const { project } = props;
  const plan = project.plan;
  const roots = plan?.matchedRoots ?? [];
  const shown = props.expanded ? roots : roots.slice(0, PROJECT_ROWS);
  const selectable = Boolean(plan?.totalCount);
  return (
    <section className="thread-maintenance__group" aria-label={project.directory.label}>
      <div className="thread-maintenance__group-head archive-settled__group-head">
        <label className="thread-maintenance__check">
          <input aria-label={`Archive settled threads in ${project.directory.label}`} checked={props.checked && selectable}
            className="settings-thread-management__checkbox-input" disabled={!selectable} type="checkbox" onChange={props.onToggle} />
          <span aria-hidden="true" className={`settings-thread-management__checkbox${props.checked && selectable ? " is-checked" : ""}`} />
        </label>
        <span className="thread-maintenance__group-name">{project.directory.label}</span>
        <span className="thread-maintenance__group-side">
          {plan ? [plural(plan.totalCount, "thread"), plan.descendantCount ? plural(plan.descendantCount, "sub-thread") : "",
            plan.skippedCount ? `${plan.skippedCount} stay` : ""].filter(Boolean).join(" · ") : ""}
        </span>
      </div>
      {project.error ? <p className="thread-maintenance__error archive-settled__group-error" role="alert">{errorText(project.error)}</p> : null}
      {shown.length ? (
        <ul className="archive-settled__list archive-settled__list--group">
          {shown.map(({ root, descendantCount }) => (
            <li key={threadSummaryIdentityKey(root)} className="archive-settled__item">
              <span className="archive-settled__item-title">{root.title}</span>
              <span className="archive-settled__item-meta">
                {[descendantCount ? `+${descendantCount}` : "", root.settledAt !== undefined ? `settled ${formatRelativeTime(root.settledAt)}` : ""]
                  .filter(Boolean).join(" · ")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {roots.length > PROJECT_ROWS ? (
        <button className="thread-maintenance__more" type="button" aria-expanded={props.expanded} onClick={props.onExpand}>
          {props.expanded ? "Show fewer" : `Show all ${roots.length.toLocaleString()} settled`}
        </button>
      ) : null}
    </section>
  );
}

/**
 * Unlock and Remove for worktrees an Archive Settled run kept because someone
 * else's Git lock holds them. The approval is the lock text the row shows;
 * the owner keeps the worktree if the lock says anything else by then.
 */
type ArchiveSettledUnlock = {
  available: boolean;
  isPending: (order: number) => boolean;
  itemFor: (outcome: ArchiveSettledOutcome) => {
    current: ThreadMaintenanceRunItem;
    resolved?: ThreadMaintenanceRunItem;
  };
  start: (
    outcome: ArchiveSettledOutcome,
    current: ThreadMaintenanceRunItem & { lockReason: string; backend: string; threadId: string; path: string },
  ) => void;
};

/** Prefer a completed removal, then the newer result, then the ledger's row. */
function newerUnlockItem(
  ledger: ThreadMaintenanceRunItem | undefined,
  local: ThreadMaintenanceRunItem | undefined,
): ThreadMaintenanceRunItem | undefined {
  if (!ledger) return local;
  if (!local) return ledger;
  if (ledger.status === "done") return ledger;
  if (local.status === "done") return local;
  return (local.finishedOrder ?? 0) > (ledger.finishedOrder ?? 0) ? local : ledger;
}

function useArchiveSettledUnlock(
  run: ArchiveSettledRunView | undefined,
  api: Pick<DesktopApi, "removeLockedThreadWorktrees"> | undefined,
  startUnlock?: ArchiveSettledController["startUnlock"],
  recordUnlock?: ArchiveSettledController["recordUnlock"],
): ArchiveSettledUnlock {
  const runGroups = run?.allGroups;
  const runGroupsRef = useRef(runGroups);
  runGroupsRef.current = runGroups;
  // Mutable refs + a version tick keep updates O(1) with no Map/Set cloning,
  // and guard synchronously against same-tick double-clicks before commit.
  const localRef = useRef<{
    groups: readonly ArchiveSettledOutcomeGroup[] | undefined;
    rows: Map<number, ThreadMaintenanceRunItem>;
    pending: Set<number>;
  }>({ groups: runGroups, rows: new Map(), pending: new Set() });
  if (localRef.current.groups !== runGroups) {
    localRef.current = { groups: runGroups, rows: new Map(), pending: new Set() };
  }
  const [localVersion, setLocalVersion] = useState(0);

  const runUnlocked = run?.unlocked;
  const runUnlocking = run?.unlocking;
  const remove = api?.removeLockedThreadWorktrees;

  const isPending = useCallback<ArchiveSettledUnlock["isPending"]>((order) => {
    void localVersion;
    return Boolean(runUnlocking?.has(order))
      || (localRef.current.groups === runGroups && localRef.current.pending.has(order));
  }, [localVersion, runGroups, runUnlocking]);

  const itemFor = useCallback<ArchiveSettledUnlock["itemFor"]>((outcome) => {
    void localVersion;
    const local = localRef.current.groups === runGroups ? localRef.current.rows.get(outcome.order) : undefined;
    const resolved = newerUnlockItem(runUnlocked?.get(outcome.order), local);
    return resolved ? { current: resolved, resolved } : { current: outcomeAsMaintenanceItem(outcome) };
  }, [localVersion, runGroups, runUnlocked]);

  const start = useCallback<ArchiveSettledUnlock["start"]>((outcome, current) => {
    if (!remove || !runGroups) return;
    if (runUnlocking?.has(outcome.order)) return;
    const local = localRef.current.groups === runGroups ? localRef.current : undefined;
    if (local?.pending.has(outcome.order)) return;
    if (newerUnlockItem(runUnlocked?.get(outcome.order), local?.rows.get(outcome.order))?.status === "done") return;
    if (startUnlock && !startUnlock(outcome.order, runGroups)) return;
    if (localRef.current.groups !== runGroups) {
      localRef.current = { groups: runGroups, rows: new Map(), pending: new Set() };
    }
    const localState = localRef.current;
    localState.pending.add(outcome.order);
    setLocalVersion((version) => version + 1);
    const federationTarget = outcome.federationTarget ?? readRendererFederationTarget();
    let call: Promise<Awaited<ReturnType<typeof remove>>>;
    try {
      call = Promise.resolve(remove({
        ...(federationTarget ? { federationTarget } : {}),
        worktrees: [{
          backend: current.backend as AppServerBackendKind,
          threadId: current.threadId,
          worktreePath: current.path,
          approvedLockReason: current.lockReason,
        }],
      }));
    } catch (error) {
      call = Promise.reject(error);
    }
    void call
      .then(
        ({ results: replies }) => replies[0] ?? { status: "error" as const, message: "No result came back." },
        (error: unknown) => ({
          status: "error" as const,
          message: error instanceof Error ? error.message : String(error),
        }),
      )
      .then((response) => {
        const nextOrder = (current.finishedOrder ?? 0) + 1;
        const nextItem = itemAfterUnlockAndRemove(current, response, nextOrder, Date.now());
        localState.pending.delete(outcome.order);
        if (localState.rows.get(outcome.order)?.status !== "done") {
          localState.rows.set(outcome.order, nextItem);
        }
        recordUnlock?.(outcome.order, nextItem, runGroups);
        if (runGroupsRef.current !== runGroups) return;
        setLocalVersion((version) => version + 1);
      });
  }, [recordUnlock, remove, runGroups, runUnlocked, runUnlocking, startUnlock]);

  return { available: Boolean(remove) && Boolean(run?.finished), isPending, itemFor, start };
}

/** Archive outcomes, grouped by reason, closed until opened. A count
 * goes up as results arrive; nothing else moves. */
function Outcomes(props: {
  run: ArchiveSettledRunView;
  onOpenThread?: (thread: { backend: string; threadId: string }) => void;
  unlock?: ArchiveSettledUnlock;
}) {
  const errorText = useFederationErrorText();
  const groups = [
    ...groupOutcomes(props.run, "failed"),
    ...groupOutcomes(props.run, "unconfirmed"),
    ...groupOutcomes(props.run, "kept"),
  ];
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (!groups.length && !props.run.notArchived && !props.run.otherGroups.groups) return null;
  return (
    <div className="archive-settled__outcomes">
      {groups.map((group) => {
        const id = `${group.kind}:${group.reason}`;
        const isOpen = open.has(id);
        return (
          <section key={id} className="archive-settled__outcome">
            <button aria-expanded={isOpen} className="archive-settled__outcome-head" type="button"
              onClick={() => setOpen((current) => {
                const next = new Set(current);
                if (!next.delete(id)) next.add(id);
                return next;
              })}>
              <span aria-hidden="true" className={`archive-settled__caret${isOpen ? " is-open" : ""}`} />
              <span aria-hidden="true" className={`archive-settled__dot is-${group.kind}`} />
              <b>{ARCHIVE_OUTCOME_LABELS[group.kind]}</b>
              <span className="archive-settled__outcome-reason" title={errorText(group.reason)}>{errorText(group.reason)}</span>
              <span className="archive-settled__outcome-count">{group.count}</span>
            </button>
            {isOpen ? (
              <ul className="archive-settled__outcome-rows">
                {/* An open group re-renders as results arrive, so it draws a
                    bounded number of rows; Copy details lists them all. */}
                {group.items.slice(0, Math.min(group.count, OUTCOME_ROWS)).map((item) => (
                  // A thread with several kept worktrees has several rows.
                  <OutcomeRow key={item.order} item={item} onOpenThread={props.onOpenThread} unlock={props.unlock} />
                ))}
                {group.count > OUTCOME_ROWS ? (
                  <li className="archive-settled__item archive-settled__more">
                    {`${(group.count - OUTCOME_ROWS).toLocaleString()} more. Copy details lists every thread.`}
                  </li>
                ) : null}
              </ul>
            ) : null}
          </section>
        );
      })}
      {props.run.otherGroups.groups ? (
        <section className="archive-settled__outcome">
          <div className="archive-settled__outcome-head is-static">
            <span aria-hidden="true" className="archive-settled__caret is-none" />
            <span aria-hidden="true" className="archive-settled__dot is-kept" />
            <b>{`${props.run.otherGroups.groups.toLocaleString()} other reasons`}</b>
            <span className="archive-settled__outcome-reason">Copy details lists every thread</span>
            <span className="archive-settled__outcome-count">{props.run.otherGroups.outcomes}</span>
          </div>
        </section>
      ) : null}
      {props.run.notArchived ? (
        <section className="archive-settled__outcome">
          <div className="archive-settled__outcome-head is-static">
            <span aria-hidden="true" className="archive-settled__caret is-none" />
            <span aria-hidden="true" className="archive-settled__dot is-stayed" />
            <b>Stayed in Settled</b>
            <span className="archive-settled__outcome-reason">
              {props.run.stopRequested ? "stopped before they were archived" : "not archived in this run"}
            </span>
            <span className="archive-settled__outcome-count">{props.run.notArchived}</span>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function OutcomeRow(props: {
  item: ArchiveSettledOutcome;
  onOpenThread?: (thread: { backend: string; threadId: string }) => void;
  unlock?: ArchiveSettledUnlock;
}) {
  const errorText = useFederationErrorText();
  const { item, onOpenThread, unlock } = props;
  const { current, resolved } = item.kind === "kept" && unlock ? unlock.itemFor(item) : {};
  const unlockable = current && unlock?.available && offersUnlockAndRemove(current) ? current : undefined;
  const unlocking = unlockable ? unlock!.isPending(item.order) : false;
  const showPath = Boolean(item.worktreePath && (item.locked || resolved));
  return (
    <li className="archive-settled__item" title={item.worktreePath}>
      <div className="archive-settled__item-text">
        <span className="archive-settled__item-title">{item.title}</span>
        {resolved ? (
          <p className={`archive-settled__item-outcome is-${resolved.status}`}>
            <b>{errorText(outcomeText(resolved))}</b>{resolved.detail ? ` · ${errorText(resolved.detail)}` : ""}
          </p>
        ) : null}
        {showPath ? <p className="thread-maintenance__path">{item.worktreePath}</p> : null}
        {resolved?.status === "kept" && resolved.lockReason !== undefined ? (
          <p className="archive-settled__item-outcome">
            {resolved.lockReason
              ? <>Git has it locked: <span className="thread-maintenance__mono">{resolved.lockReason}</span></>
              : "Git has it locked, with no reason given."}
          </p>
        ) : null}
      </div>
      {unlockable || (onOpenThread && item.backend) ? (
        <span className="archive-settled__item-actions">
          {unlockable ? (
            <button className="button button--ghost thread-maintenance__button archive-settled__unlock" type="button"
              disabled={unlocking} aria-label={`Unlock and remove ${item.title}`}
              onClick={() => unlock!.start(item, unlockable)}>
              {unlocking ? "Removing…" : "Unlock and Remove"}
            </button>
          ) : null}
          {onOpenThread && item.backend ? (
            <button className="archive-settled__open" type="button" aria-label={`Open thread ${item.title}`}
              onClick={() => onOpenThread({ backend: item.backend, threadId: item.threadId })}>Open</button>
          ) : null}
        </span>
      ) : null}
    </li>
  );
}

/**
 * The dialog's inside while it shows Archive Settled. Compact drops the tabs
 * and the dialog's long description and keeps the maintenance shell: the
 * same Minimize and Close, the same Escape, and closing a run that is still
 * archiving only minimizes it.
 */
export function ArchiveSettledFrame(props: {
  dialogRef: Ref<HTMLDivElement>;
  compact: boolean;
  tabs?: ReactNode;
  controller: ArchiveSettledController;
  directories: readonly ArchiveSettledDirectory[];
  defaultProject?: ArchiveSettledDirectory;
  cleanup?: ArchiveSettledCleanup;
  desktopApi?: Pick<DesktopApi, "removeLockedThreadWorktrees">;
  onClose: () => void;
  onMinimize?: () => void;
  onExpand?: () => void;
  onOpenThread?: (thread: { backend: string; threadId: string }) => void;
  onStatus?: (status: ThreadMaintenanceSessionStatus) => void;
}) {
  const close = (): void => {
    if (view.closeMinimizes && props.onMinimize) props.onMinimize();
    else props.onClose();
  };
  const view = useArchiveSettledView({ ...props, onClose: close });
  const { phase, detail } = archiveSettledStatus(props.controller);
  const onStatus = props.onStatus;
  useEffect(() => {
    onStatus?.({ phase, ...(detail ? { detail } : {}), settled: true });
  }, [onStatus, phase, detail]);
  const closeLabel = view.closeMinimizes ? "Close; archiving keeps going" : "Close archive settled";
  return (
    <div ref={props.dialogRef} aria-labelledby="thread-maintenance-title" aria-modal="true"
      className={`thread-maintenance${props.compact ? " thread-maintenance--compact" : ""}`} role="dialog" tabIndex={-1}>
      <div className="thread-maintenance__head">
        <div>
          <h2 id="thread-maintenance-title">{props.compact ? view.title : "Thread maintenance"}</h2>
          <p>{props.compact
            ? view.subtitle
            : "Find idle threads and the checkouts they keep on disk. Archive what you are done with. Changes are saved before any checkout is removed."}</p>
        </div>
        <div className="thread-maintenance__head-side">
          {view.chip ? <span className="settings-pathrow__chip">{view.chip}</span> : null}
          {props.onMinimize ? (
            <button aria-label="Minimise archive settled" className="workspace-handoff-dialog__close tooltip-target"
              data-tooltip="Keep this in a notice. Archiving keeps going." type="button" onClick={props.onMinimize}>
              <MinimizeIcon size={14} />
            </button>
          ) : null}
          <button aria-label={closeLabel} className="workspace-handoff-dialog__close tooltip-target" data-tooltip={closeLabel}
            type="button" onClick={close}><CloseIcon size={14} /></button>
        </div>
      </div>
      {props.tabs}
      <div className="thread-maintenance__body">{view.body}</div>
      <div className="thread-maintenance__foot">{view.foot}</div>
    </div>
  );
}
