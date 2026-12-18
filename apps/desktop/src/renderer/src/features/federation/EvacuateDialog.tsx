import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  HandoffInstanceThreadResult,
  StartThreadEvacuationRequest,
  ThreadEvacuationSnapshot,
  ThreadEvacuationThreadState,
  ThreadHandoffSummaryMode,
} from "@pwragent/shared/contracts/thread-instance-handoff";
import { Select, type SelectOption } from "../../components/Select";
import { CelestialIcon, ChevronRightIcon } from "../../icons";
import type { ProjectIdentity } from "../../lib/federation-project-match";
import { flyBetween } from "../../lib/fly-between";
import { useModalDialog } from "../../lib/useModalDialog";
import { InstanceGlyph } from "./InstanceGlyph";
import type { FindThreadHandoffRepository } from "./SendThreadToMachineDialog";
import { THREAD_HANDOFF_TARGET_STATE_LABEL, type ThreadHandoffTarget } from "./thread-handoff-targets";

/** One thread the dialog can offer, as the window already knows it. */
export type EvacuationCandidate = {
  key: string;
  backend: AppServerBackendKind;
  threadId: string;
  title: string;
  state: "running" | "attention" | "unread" | "idle";
  /** The thread's Git project; absent for a workspace without Git. */
  project?: ProjectIdentity;
  /** Why it cannot move, shown in place of its checkbox. */
  unavailableReason?: string;
};

type Filter = "all" | "running" | "attention";
type Lookup = { state: "checking" } | { state: "found"; path: string } | { state: "missing" };

const STATE_LABEL: Record<EvacuationCandidate["state"], string> = {
  running: "Running",
  attention: "Attention",
  unread: "Unread",
  idle: "Idle",
};
const STATE_ORDER: Record<EvacuationCandidate["state"], number> = { running: 0, attention: 1, unread: 2, idle: 3 };

/** How long a finished run that quits when done waits for Stay Open. */
export const EVACUATE_QUIT_COUNTDOWN_SECONDS = 5;

export function evacuationBackendLabel(backend: AppServerBackendKind): string {
  if (backend === "codex") return "Codex";
  if (backend === "claude") return "Claude";
  const id = backend.replace(/^acp:/, "");
  return id ? `${id.charAt(0).toUpperCase()}${id.slice(1)}` : backend;
}

function projectKey(project: ProjectIdentity): string {
  return project.repositoryKey ?? project.path ?? project.label;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** "4 of 7 moved · 1 failed": a run's aggregate, for the dialog and its toast. */
export function evacuationAggregate(snapshot: ThreadEvacuationSnapshot): {
  moved: number;
  failed: number;
  total: number;
  text: string;
} {
  const moved = snapshot.threads.filter((thread) => thread.status === "moved").length;
  const failed = snapshot.threads.filter((thread) => thread.status === "failed").length;
  const total = snapshot.threads.length;
  return { moved, failed, total, text: `${moved} of ${total} moved${failed ? ` · ${failed} failed` : ""}` };
}

/** The row's status text while a run is going. Never color alone. */
export function evacuationRowStatus(thread: ThreadEvacuationThreadState): string {
  switch (thread.status) {
    case "queued":
      return "Queued";
    case "summarizing":
      return thread.progress?.summarize === "wrap_up" ? "Wrapping up" : "Summarizing";
    case "transferring": {
      const progress = thread.progress;
      if (progress?.phase === "send") {
        const sent = progress.bytesSent ?? progress.bytesCommitted;
        if (progress.link === "waiting") return "Waiting for the connection";
        if (progress.bytesTotal && sent !== undefined) {
          return `Sending ${Math.max(0, Math.min(100, Math.floor((sent / progress.bytesTotal) * 100)))}%`;
        }
        return "Sending";
      }
      if (progress?.phase === "import") return "Opening";
      if (progress?.phase === "verify" || progress?.phase === "lock") return "Locking here";
      return "Packaging";
    }
    case "moved":
      return "Moved";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

function TargetMark(props: { target: ThreadHandoffTarget }) {
  return props.target.celestialIcon ? (
    <CelestialIcon icon={props.target.celestialIcon} size={13} />
  ) : (
    <InstanceGlyph instanceId={props.target.instanceId} size={13} />
  );
}

/**
 * Move Work to Another Machine: choose a machine and the threads, and each
 * one moves there as a single Move would. Built for closing a laptop: it can
 * quit PwrAgent once every thread has moved. The run lives in main; closing
 * this dialog leaves it running, and reopening shows it again.
 */
export function EvacuateDialog(props: {
  candidates: readonly EvacuationCandidate[];
  targets: readonly ThreadHandoffTarget[];
  initialTargetId?: string;
  initialQuitWhenDone?: boolean;
  /** Select exactly these threads (a sidebar multi-selection), by candidate key. */
  initialSelectedKeys?: readonly string[];
  findRepository?: FindThreadHandoffRepository;
  loadTargetBackends?: (instanceId: string) => Promise<BackendSummary[]>;
  /** The run this window started or found running, if any. */
  snapshot?: ThreadEvacuationSnapshot;
  onStart: (request: StartThreadEvacuationRequest) => void;
  onCancelRun: (evacuationId: string) => void;
  onRetryFailed: (evacuationId: string) => void;
  onOpenResult?: (result: HandoffInstanceThreadResult) => void;
  onQuit: () => void;
  onClose: () => void;
  /**
   * Sends a running move to the toast stack, from this rect. Escape and Run
   * in Background minimise rather than close while a run goes on.
   */
  onMinimise?: (from: DOMRect | undefined) => void;
  /** The rect to fly in from, when the dialog reopens from its toast. */
  flyFrom?: DOMRect;
  /** Set while a start request is in flight, or with its refusal. */
  starting?: boolean;
  error?: string;
}) {
  const { candidates, targets, findRepository, loadTargetBackends, snapshot } = props;
  const [targetId, setTargetId] = useState<string | undefined>(() =>
    props.initialTargetId && targets.some((target) => target.instanceId === props.initialTargetId && target.availability === "available")
      ? props.initialTargetId
      : targets.find((target) => target.availability === "available")?.instanceId);
  const [filter, setFilter] = useState<Filter>("all");
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => {
    if (props.initialSelectedKeys) {
      const requested = new Set(props.initialSelectedKeys);
      return new Set(candidates
        .filter((candidate) => !candidate.unavailableReason && requested.has(candidate.key))
        .map((candidate) => candidate.key));
    }
    return new Set(candidates
      .filter((candidate) => !candidate.unavailableReason && candidate.state !== "idle")
      .map((candidate) => candidate.key));
  });
  const [summaryMode, setSummaryMode] = useState<ThreadHandoffSummaryMode>("agent");
  const [backend, setBackend] = useState<string>("same");
  const [model, setModel] = useState<string>("same");
  const [effort, setEffort] = useState<string>("same");
  const [quitWhenDone, setQuitWhenDone] = useState(props.initialQuitWhenDone === true);
  // Machines that cannot take work fold away unless there is nothing else to show.
  const [showUnavailable, setShowUnavailable] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [lookups, setLookups] = useState<Record<string, Lookup>>({});
  const [typedPaths, setTypedPaths] = useState<Record<string, string>>({});
  // Keyed by candidate.key (not shared project key) so multiple rows sharing a
  // missing project never mount competing autoFocus inputs that blur each other.
  const [editingRowKey, setEditingRowKey] = useState<string>();
  const [targetBackends, setTargetBackends] = useState<BackendSummary[]>([]);
  const [countdown, setCountdown] = useState<number>();
  const running = snapshot?.phase === "running";
  const minimise = (): void => {
    props.onMinimise?.(dialogRef.current?.getBoundingClientRect());
  };
  const dialogRef = useModalDialog({
    onClose: () => {
      if (running && props.onMinimise) minimise();
      else props.onClose();
    },
  });
  const flyFrom = props.flyFrom;
  useLayoutEffect(() => {
    if (flyFrom && dialogRef.current) flyBetween(flyFrom, dialogRef.current);
  }, [dialogRef, flyFrom]);
  // A run shows only its own state: no lookups for the picker it replaced.
  const showingRun = snapshot !== undefined;

  const projects = useMemo(() => {
    const byKey = new Map<string, ProjectIdentity>();
    for (const candidate of candidates) {
      if (candidate.project) byKey.set(projectKey(candidate.project), candidate.project);
    }
    return byKey;
  }, [candidates]);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const projectKeysSignature = [...projects.keys()].sort().join("\0");
  const startedLookupsRef = useRef<{ fn: FindThreadHandoffRepository | undefined; keys: Set<string> }>({
    fn: undefined,
    keys: new Set(),
  });
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (showingRun || !targetId || !findRepository) return;
    if (startedLookupsRef.current.fn !== findRepository) {
      startedLookupsRef.current = { fn: findRepository, keys: new Set() };
    }
    const pending: Array<[string, string, ProjectIdentity]> = [];
    for (const [key, project] of projectsRef.current) {
      const lookupKey = `${targetId}\n${key}`;
      if (startedLookupsRef.current.keys.has(lookupKey)) continue;
      startedLookupsRef.current.keys.add(lookupKey);
      pending.push([lookupKey, key, project]);
    }
    if (!pending.length) return;
    setLookups((current) => {
      const next = { ...current };
      for (const [lookupKey] of pending) next[lookupKey] = { state: "checking" };
      return next;
    });
    for (const [lookupKey, _key, project] of pending) {
      void findRepository(targetId, project)
        .then((match): Lookup => match ? { state: "found", path: match.path } : { state: "missing" })
        .catch((): Lookup => ({ state: "missing" }))
        .then((lookup) => {
          if (mountedRef.current && startedLookupsRef.current.fn === findRepository) {
            setLookups((current) => ({ ...current, [lookupKey]: lookup }));
          }
        });
    }
  }, [findRepository, projectKeysSignature, showingRun, targetId]);

  useEffect(() => {
    if (showingRun || !targetId || !loadTargetBackends) {
      setTargetBackends([]);
      return;
    }
    let cancelled = false;
    setTargetBackends([]);
    void loadTargetBackends(targetId)
      .then((backends) => {
        if (!cancelled) setTargetBackends(backends.filter((summary) => summary.available));
      })
      .catch(() => {
        if (!cancelled) setTargetBackends([]);
      });
    return () => {
      cancelled = true;
    };
  }, [loadTargetBackends, showingRun, targetId]);

  const pathFor = (candidate: EvacuationCandidate): string | undefined => {
    if (!candidate.project || !targetId) return undefined;
    const lookupKey = `${targetId}\n${projectKey(candidate.project)}`;
    const typed = typedPaths[lookupKey]?.trim();
    if (typed) return typed;
    const lookup = lookups[lookupKey];
    return lookup?.state === "found" ? lookup.path : undefined;
  };
  const movable = (candidate: EvacuationCandidate): boolean =>
    !candidate.unavailableReason && (!candidate.project || Boolean(pathFor(candidate)));

  const sorted = useMemo(() => [...candidates].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]), [candidates]);
  const shown = sorted.filter((candidate) => filter === "all"
    || (filter === "running" ? candidate.state === "running" : candidate.state === "attention"));
  const chosen = candidates.filter((candidate) => selected.has(candidate.key) && movable(candidate));
  const eligible = candidates.filter(movable);
  const target = targets.find((candidate) => candidate.instanceId === targetId);
  const targetLabel = target ? target.shortLabel ?? target.label : "another machine";
  const backendSummary = targetBackends.find((summary) => summary.kind === backend);
  const effectiveBackend = backend !== "same" && backendSummary ? backend : "same";
  const models = backendSummary?.launchpadOptions?.models ?? [];
  const modelEntry = effectiveBackend !== "same" ? models.find((entry) => entry.id === model) : undefined;
  const effectiveModel = model !== "same" && modelEntry ? model : "same";
  const efforts = effectiveBackend !== "same"
    ? (modelEntry?.reasoningEfforts ?? backendSummary?.launchpadOptions?.reasoningEfforts ?? [])
    : [];
  const effectiveEffort = effort !== "same" && efforts.includes(effort) ? effort : "same";

  const finished = snapshot && snapshot.phase !== "running";
  const allMoved = snapshot?.phase === "done";
  const quitFiredRef = useRef<string | undefined>(undefined);
  const onQuitRef = useRef(props.onQuit);
  onQuitRef.current = props.onQuit;
  useEffect(() => {
    if (!allMoved || !snapshot?.quitWhenDone) {
      setCountdown(undefined);
      return;
    }
    quitFiredRef.current = undefined;
    setCountdown(EVACUATE_QUIT_COUNTDOWN_SECONDS);
    const timer = setInterval(() => {
      setCountdown((value) => {
        if (value === undefined || value <= 0) {
          clearInterval(timer);
          return value;
        }
        const next = value - 1;
        if (next <= 0) clearInterval(timer);
        return next;
      });
    }, 1_000);
    return () => clearInterval(timer);
  }, [allMoved, snapshot?.quitWhenDone, snapshot?.evacuationId]);
  useEffect(() => {
    if (countdown !== undefined && countdown <= 0 && snapshot && quitFiredRef.current !== snapshot.evacuationId) {
      quitFiredRef.current = snapshot.evacuationId;
      onQuitRef.current();
    }
  }, [countdown, snapshot]);

  const start = (): void => {
    if (!targetId || !chosen.length || props.starting) return;
    props.onStart({
      targetInstanceId: targetId,
      targetLabel,
      quitWhenDone,
      defaults: {
        summaryMode,
        ...(effectiveBackend !== "same" ? { backend: effectiveBackend as AppServerBackendKind } : {}),
        ...(effectiveBackend !== "same" && effectiveModel !== "same" ? { model: effectiveModel } : {}),
        ...(effectiveBackend !== "same" && effectiveEffort !== "same" ? { reasoningEffort: effectiveEffort } : {}),
      },
      threads: chosen.map((candidate) => ({
        backend: candidate.backend,
        threadId: candidate.threadId,
        title: candidate.title,
        ...(pathFor(candidate) ? { targetRepositoryPath: pathFor(candidate)! } : {}),
      })),
    });
  };

  const toggle = (key: string): void => setSelected((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });
  const allChecked = eligible.length > 0 && eligible.every((candidate) => selected.has(candidate.key));
  const someChecked = eligible.some((candidate) => selected.has(candidate.key));

  if (snapshot) {
    const { moved, failed, total, text: aggregate } = evacuationAggregate(snapshot);
    const runLabel = snapshot.targetLabel ?? targetLabel;
    const title = running
      ? `Moving ${plural(total, "thread", "threads")} to ${runLabel}`
      : allMoved
        ? `Moved ${plural(total, "thread", "threads")} to ${runLabel}`
        : snapshot.phase === "cancelled" ? "Move cancelled" : `Moved ${moved} of ${plural(total, "thread", "threads")}`;
    return createPortal(
      <div className="workspace-handoff-modal">
        <div
          ref={dialogRef}
          aria-busy={running ? "true" : undefined}
          aria-labelledby="evacuate-dialog-title"
          aria-modal="true"
          className="workspace-handoff-dialog evacuate-dialog"
          role="dialog"
          tabIndex={-1}
        >
          <div className="evacuate-dialog__header">
            <h2 className="tooltip-target" data-tooltip={title} id="evacuate-dialog-title">{title}</h2>
            <div
              aria-label="Threads moved"
              aria-valuemax={total}
              aria-valuemin={0}
              aria-valuenow={moved}
              aria-valuetext={aggregate.replace(" · ", ", ")}
              className="evacuate-dialog__bar"
              role="progressbar"
            >
              <span style={{ width: `${total ? Math.round((moved / total) * 100) : 0}%` }} />
            </div>
            <p className="evacuate-dialog__aggregate" aria-live="polite">{aggregate}</p>
          </div>
          <ul className="evacuate-dialog__run-list">
            {snapshot.threads.map((thread) => (
              <li key={`${thread.backend}:${thread.threadId}`} className={`evacuate-dialog__run-row evacuate-dialog__run-row--${thread.status}`}>
                <span className="evacuate-dialog__title tooltip-target" data-tooltip={thread.title ?? thread.threadId}>
                  {thread.title ?? thread.threadId}
                </span>
                <span className="evacuate-dialog__status">{evacuationRowStatus(thread)}</span>
                {thread.status === "failed" && thread.error ? (
                  <span className="evacuate-dialog__error">{thread.error}</span>
                ) : null}
                {thread.status === "moved" && thread.result && props.onOpenResult ? (
                  <button
                    className="button button--ghost evacuate-dialog__open tooltip-target"
                    data-tooltip={`Open on ${runLabel}`}
                    type="button"
                    onClick={() => props.onOpenResult!(thread.result!)}
                  >
                    Open on {runLabel}
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="evacuate-dialog__footer">
            {finished && failed ? (
              <p className="workspace-handoff-dialog__note" role="status">
                {failed === 1 ? "1 thread stayed here and keeps" : `${failed} threads stayed here and keep`} working normally.
              </p>
            ) : null}
            {running && snapshot.quitWhenDone ? (
              <p className="workspace-handoff-dialog__note">Quits when every thread has moved.</p>
            ) : null}
            {countdown !== undefined ? (
              <p className="workspace-handoff-dialog__note" role="status">Quitting in {Math.max(0, countdown)} s</p>
            ) : null}
            {props.error ? <p className="workspace-handoff-dialog__error" role="alert">{props.error}</p> : null}
            <div className="workspace-handoff-dialog__actions">
              {running ? (
                <>
                  <button className="button button--ghost" type="button" onClick={props.onMinimise ? minimise : props.onClose}>
                    Run in Background
                  </button>
                  <button className="button button--ghost" type="button" onClick={() => props.onCancelRun(snapshot.evacuationId)}>
                    Cancel Remaining
                  </button>
                </>
              ) : (
                <>
                  {countdown !== undefined ? (
                    <button className="button button--ghost" type="button" onClick={() => setCountdown(undefined)}>
                      Stay Open
                    </button>
                  ) : null}
                  {failed ? (
                    <button className="button button--ghost" type="button" onClick={() => props.onRetryFailed(snapshot.evacuationId)}>
                      Retry Failed
                    </button>
                  ) : null}
                  {snapshot.quitWhenDone && !allMoved ? (
                    <button className="button button--ghost" type="button" onClick={props.onQuit}>
                      Quit Anyway
                    </button>
                  ) : null}
                  <button className="button button--primary" type="button" onClick={props.onClose}>
                    Close
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>,
      document.body,
    );
  }

  const backendOptions: SelectOption[] = [
    { value: "same", label: "Same as each thread" },
    ...targetBackends.map((summary) => ({ value: summary.kind, label: summary.label })),
  ];
  const modelOptions: SelectOption[] = [
    { value: "same", label: "Default model" },
    ...models.map((entry) => ({ value: entry.id, label: entry.label ?? entry.id })),
  ];
  const effortOptions: SelectOption[] = [
    { value: "same", label: "Default effort" },
    ...efforts.map((value) => ({ value, label: value.charAt(0).toUpperCase() + value.slice(1) })),
  ];
  const primaryLabel = quitWhenDone
    ? `Move ${plural(chosen.length, "Thread", "Threads")} and Quit`
    : `Move ${plural(chosen.length, "Thread", "Threads")} to ${targetLabel}`;
  const disabledReason = !target || target.availability !== "available"
    ? "Connect another PwrAgent to move threads there."
    : !chosen.length ? "Select at least one thread." : undefined;

  const availableTargets = targets.filter((candidate) => candidate.availability === "available");
  const unavailableTargets = targets.filter((candidate) => candidate.availability !== "available");
  // Derived, not seeded at open: if the last available machine leaves, the
  // rest must show, since the disclosure needs one to sit under.
  const unavailableShown = showUnavailable || availableTargets.length === 0;
  // Machines that can take work lead; the chosen one stays listed even if it
  // drops offline while the rest are folded.
  const leadsList = (candidate: ThreadHandoffTarget): boolean =>
    candidate.availability === "available" || candidate.instanceId === targetId;
  const shownTargets = [
    ...targets.filter(leadsList),
    ...(unavailableShown ? targets.filter((candidate) => !leadsList(candidate)) : []),
  ];
  const agentSummary = effectiveBackend === "same"
    ? "Same agent as each thread"
    : [
      backendSummary?.label ?? effectiveBackend,
      modelEntry ? modelEntry.label ?? modelEntry.id : undefined,
      effectiveEffort !== "same" ? effectiveEffort.charAt(0).toUpperCase() + effectiveEffort.slice(1) : undefined,
    ].filter(Boolean).join(" · ");
  const optionsSummary = `${agentSummary} · ${summaryMode === "agent" ? "Agent writes the summary" : "Transcript digest"}`;

  return createPortal(
    <div className="workspace-handoff-modal">
      <div
        ref={dialogRef}
        aria-labelledby="evacuate-dialog-title"
        aria-modal="true"
        className="workspace-handoff-dialog evacuate-dialog"
        role="dialog"
        tabIndex={-1}
      >
        <div className="evacuate-dialog__header">
          <h2 id="evacuate-dialog-title">Move Work to Another Machine</h2>
          <p>Threads continue there with a handoff summary and their uncommitted work.</p>
        </div>
        <div className="evacuate-dialog__body">
          <div className="workspace-handoff-dialog__field">
            <span id="evacuate-machine-label">Machine</span>
            {shownTargets.length ? (
              <div
                aria-labelledby="evacuate-machine-label"
                className="thread-handoff-dialog__machines evacuate-dialog__machines"
                id="evacuate-machines"
                role="radiogroup"
              >
                {shownTargets.map((candidate) => {
                  const unavailable = candidate.availability !== "available";
                  return (
                    <button
                      key={candidate.instanceId}
                      aria-checked={candidate.instanceId === targetId}
                      className="thread-handoff-dialog__machine"
                      disabled={unavailable}
                      role="radio"
                      type="button"
                      onClick={() => {
                        if (candidate.instanceId === targetId) return;
                        setTargetId(candidate.instanceId);
                        setBackend("same");
                        setModel("same");
                        setEffort("same");
                        setEditingRowKey(undefined);
                      }}
                    >
                      <span aria-hidden="true" className="thread-handoff-dialog__machine-mark">
                        <TargetMark target={candidate} />
                      </span>
                      <span className="thread-handoff-dialog__machine-label tooltip-target" data-tooltip={candidate.label}>
                        {candidate.shortLabel ?? candidate.label}
                      </span>
                      {unavailable ? (
                        <span className="thread-handoff-dialog__machine-state">
                          {THREAD_HANDOFF_TARGET_STATE_LABEL[candidate.availability]}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {availableTargets.length && unavailableTargets.length ? (
              <button
                aria-controls="evacuate-machines"
                aria-expanded={unavailableShown}
                className="thread-handoff-dialog__disclosure"
                type="button"
                onClick={() => setShowUnavailable((open) => !open)}
              >
                <ChevronRightIcon aria-hidden="true" size={12} />
                {plural(unavailableTargets.length, "unavailable machine", "unavailable machines")}
              </button>
            ) : null}
          </div>
          <div className="evacuate-dialog__options">
            <button
              aria-controls="evacuate-options"
              aria-expanded={optionsOpen}
              className="thread-handoff-dialog__disclosure evacuate-dialog__options-toggle"
              type="button"
              onClick={() => setOptionsOpen((open) => !open)}
            >
              <ChevronRightIcon aria-hidden="true" size={12} />
              <span className="evacuate-dialog__options-label">Handoff options</span>
              {optionsOpen ? null : (
                <span className="evacuate-dialog__options-summary tooltip-target" data-tooltip={optionsSummary}>
                  {optionsSummary}
                </span>
              )}
            </button>
            {optionsOpen ? (
              <div className="evacuate-dialog__options-body" id="evacuate-options">
                <div className="workspace-handoff-dialog__field">
                  <span id="evacuate-continue-label">Continue with</span>
                  <div className="evacuate-dialog__continue">
                    <Select
                      aria-labelledby="evacuate-continue-label"
                      className="thread-handoff-dialog__select"
                      options={backendOptions}
                      valueTooltip
                      value={effectiveBackend}
                      onChange={(value) => {
                        setBackend(value);
                        setModel("same");
                        setEffort("same");
                      }}
                    />
                    {effectiveBackend !== "same" && models.length ? (
                      <Select aria-label="Model" className="thread-handoff-dialog__select" options={modelOptions} value={effectiveModel} valueTooltip onChange={(value) => {
                        setModel(value);
                        setEffort("same");
                      }} />
                    ) : null}
                    {effectiveBackend !== "same" && efforts.length ? (
                      <Select aria-label="Reasoning effort" className="thread-handoff-dialog__select" options={effortOptions} value={effectiveEffort} valueTooltip onChange={setEffort} />
                    ) : null}
                  </div>
                </div>
                <div className="workspace-handoff-dialog__field">
                  <span id="evacuate-summary-label">Summary</span>
                  <div aria-labelledby="evacuate-summary-label" className="evacuate-dialog__segments" role="radiogroup">
                    {(["agent", "digest"] as const).map((mode) => (
                      <button
                        key={mode}
                        aria-checked={summaryMode === mode}
                        className="evacuate-dialog__segment"
                        role="radio"
                        type="button"
                        onClick={() => setSummaryMode(mode)}
                      >
                        {mode === "agent" ? "Agent writes it" : "Transcript digest"}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
          <div className="evacuate-dialog__table">
            <div className="evacuate-dialog__table-head">
              <button
                aria-checked={allChecked ? "true" : someChecked ? "mixed" : "false"}
                aria-label={`${chosen.length} of ${eligible.length} threads selected`}
                className="evacuate-dialog__check"
                role="checkbox"
                type="button"
                onClick={() => setSelected(allChecked ? new Set() : new Set(eligible.map((candidate) => candidate.key)))}
              />
              <span className="evacuate-dialog__count">{chosen.length} of {eligible.length} threads selected</span>
              <div aria-label="Show" className="evacuate-dialog__segments" role="radiogroup">
                {(["all", "running", "attention"] as const).map((value) => (
                  <button
                    key={value}
                    aria-checked={filter === value}
                    className="evacuate-dialog__segment"
                    role="radio"
                    type="button"
                    onClick={() => setFilter(value)}
                  >
                    {value === "all" ? "All" : value === "running" ? "Running" : "Attention"}
                  </button>
                ))}
              </div>
            </div>
            {shown.length ? (
              <ul className="evacuate-dialog__rows">
                {shown.map((candidate) => {
                  const key = candidate.project ? projectKey(candidate.project) : undefined;
                  const pathKey = key && targetId ? `${targetId}\n${key}` : undefined;
                  const lookup = pathKey ? lookups[pathKey] : undefined;
                  const typedPath = pathKey ? typedPaths[pathKey]?.trim() || undefined : undefined;
                  const path = pathFor(candidate);
                  const canMove = movable(candidate);
                  const projectText = !candidate.project
                    ? "No Git"
                    : path
                      ? candidate.project.label
                      : lookup?.state === "checking" ? "Checking…" : "Not found";
                  return (
                    <li key={candidate.key} className="evacuate-dialog__row">
                      {candidate.unavailableReason ? (
                        <span className="evacuate-dialog__check evacuate-dialog__check--none" aria-hidden="true" />
                      ) : (
                        <button
                          aria-checked={canMove && selected.has(candidate.key)}
                          aria-disabled={canMove ? undefined : "true"}
                          aria-label={candidate.title}
                          className="evacuate-dialog__check"
                          role="checkbox"
                          type="button"
                          onClick={() => {
                            if (canMove) toggle(candidate.key);
                          }}
                        />
                      )}
                      <span className="evacuate-dialog__title tooltip-target" data-tooltip={candidate.title}>{candidate.title}</span>
                      {candidate.unavailableReason ? (
                        <span className="evacuate-dialog__meta">
                          <span className="evacuate-dialog__reason tooltip-target" data-tooltip={candidate.unavailableReason}>
                            {candidate.unavailableReason}
                          </span>
                        </span>
                      ) : (
                        <span className="evacuate-dialog__meta">
                          <span className={`evacuate-dialog__state evacuate-dialog__state--${candidate.state}`}>
                            {STATE_LABEL[candidate.state]}
                          </span>
                          <span className="evacuate-dialog__project">
                            <span
                              className="evacuate-dialog__project-label tooltip-target"
                              data-tooltip={path && path !== projectText ? `${projectText}\n${path}` : projectText}
                            >
                              {projectText}
                            </span>
                            {candidate.project && lookup?.state !== "checking" && pathKey && (!path || typedPath) ? (
                              <button
                                className="evacuate-dialog__link"
                                type="button"
                                onClick={() => setEditingRowKey(candidate.key)}
                              >
                                {typedPath ? "Edit path" : "Choose path"}
                              </button>
                            ) : null}
                          </span>
                          <span
                            className="evacuate-dialog__agent tooltip-target"
                            data-tooltip={evacuationBackendLabel(candidate.backend)}
                          >
                            {evacuationBackendLabel(candidate.backend)}
                          </span>
                        </span>
                      )}
                      {pathKey && editingRowKey === candidate.key ? (
                        <input
                          aria-label={`Repository path on ${targetLabel} for ${candidate.project?.label ?? candidate.title}`}
                          autoFocus
                          className="workspace-handoff-dialog__text-input evacuate-dialog__path"
                          placeholder={`Absolute path to a clone on ${targetLabel}`}
                          spellCheck={false}
                          type="text"
                          value={typedPaths[pathKey] ?? ""}
                          onBlur={() => setEditingRowKey(undefined)}
                          onChange={(event) => {
                            const value = event.target.value;
                            setTypedPaths((current) => ({ ...current, [pathKey]: value }));
                          }}
                        />
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="evacuate-dialog__empty">
                {candidates.length ? "No threads match." : "Nothing to move. Threads with scheduled actions or locks stay here."}
              </p>
            )}
          </div>
        </div>
        <div className="evacuate-dialog__footer">
          {props.error ? <p className="workspace-handoff-dialog__error" role="alert">{props.error}</p> : null}
          {disabledReason ? <p className="evacuate-dialog__hint" role="status">{disabledReason}</p> : null}
          {chosen.some((candidate) => candidate.state === "running") ? (
            <p className="workspace-handoff-dialog__note">Running turns get 2 min to wrap up and write their summary.</p>
          ) : null}
          <div className="evacuate-dialog__footer-row">
            <button
              aria-checked={quitWhenDone}
              className="evacuate-dialog__quit"
              role="checkbox"
              type="button"
              onClick={() => setQuitWhenDone((value) => !value)}
            >
              <span aria-hidden="true" className="evacuate-dialog__check-mark" />
              Quit PwrAgent when every thread has moved
            </button>
            <div className="workspace-handoff-dialog__actions">
              <button className="button button--ghost" type="button" onClick={props.onClose}>
                Cancel
              </button>
              <button
                className="button button--primary evacuate-dialog__primary tooltip-target"
                data-tooltip={primaryLabel}
                disabled={Boolean(disabledReason) || props.starting}
                type="button"
                onClick={start}
              >
                {primaryLabel}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
