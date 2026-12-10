import {
  atlassianScopeChanges,
  atlassianScopeFromSnapshot,
  FactoryAtlassianPrdBadge,
  FactoryAtlassianScopeFields,
  formatAtlassianIssueCounts,
  isAtlassianConfigured,
  useAtlassianScopeOptions,
} from "./FactoryAtlassianScope";
import { FactoryLinearScopeFields, FactoryLinearScopeWarning, isWholeTeamScope, resolveLinearProjectOption, useLinearScopeDraft, useLinearScopeOptions } from "./FactoryLinearScope";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  FACTORY_DELIVERY_LOOP_COLUMNS,
  FACTORY_DELIVERY_LOOP_TERMINAL_STATES,
  mapDeliveryStateToColumn,
  resolveFactoryTrackerAvailability,
  type FactoryDeliveryLoopAttemptCategory,
  type FactoryDeliveryLoopCaps,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopPlannedAction,
  type FactoryDeliveryLoopPreflightStatus,
  type FactoryDeliveryLoopQuotedComment,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import {
  BanIcon,
  CheckIcon,
  ClockIcon,
  CloseIcon,
  InfoIcon,
  ShieldIcon,
  UserIcon,
} from "../../icons";
import { useSettingsDraft } from "../settings/useSettingsDraft";
import { deliveryLoopPrSummary } from "./factory-pr-summary";
import { FactoryPrChip, isFactoryCardControlClick } from "./FactoryPrChip";

interface CapDescriptor {
  key: keyof Pick<
    FactoryDeliveryLoopCaps,
    "implement" | "ciFix" | "reviewFix" | "mergeQueueFix" | "noCiTicks" | "totalAttempts"
  >;
  attemptKey: "implement" | "ciFix" | "reviewFix" | "mergeQueueFix" | "noCiTicks" | "total";
  refundKey?: FactoryDeliveryLoopAttemptCategory;
  label: string;
}

const CAP_ROWS: readonly CapDescriptor[] = [
  { key: "implement", attemptKey: "implement", refundKey: "implement", label: "Implement dispatches" },
  { key: "ciFix", attemptKey: "ciFix", refundKey: "ci_fix", label: "CI fixes (failed checks, conflicts)" },
  { key: "reviewFix", attemptKey: "reviewFix", refundKey: "review_fix", label: "Review fixes" },
  { key: "mergeQueueFix", attemptKey: "mergeQueueFix", refundKey: "merge_queue_fix", label: "Merge-queue fixes" },
  { key: "noCiTicks", attemptKey: "noCiTicks", refundKey: "no_ci", label: "Ticks with no CI reported" },
  { key: "totalAttempts", attemptKey: "total", label: "Attempts in total" },
];

type CapDraftFields = {
  implement: number;
  ciFix: number;
  reviewFix: number;
  mergeQueueFix: number;
  noCiTicks: number;
  totalAttempts: number;
  infraFailures: number;
};

const PREFLIGHT_BADGE: Record<
  Exclude<FactoryDeliveryLoopPreflightStatus, "none">,
  { tone: "success" | "info" | "quiet"; label: string }
> = {
  posted: { tone: "success", label: "Pre-flight posted" },
  running: { tone: "info", label: "Pre-flight running" },
  skipped: { tone: "quiet", label: "Pre-flight off" },
};

function formatClockTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatCategoryLabel(category: FactoryDeliveryLoopAttemptCategory): string {
  switch (category) {
    case "implement":
      return "implement";
    case "ci_fix":
      return "CI fix";
    case "review_fix":
      return "review fix";
    case "merge_queue_fix":
      return "merge-queue fix";
    case "no_ci":
      return "no-CI";
    case "reviewer_boot":
      return "reviewer";
  }
}

function formatTickSummary(snapshot: FactoryDeliveryLoopSnapshot): string {
  const tick = snapshot.lastTick;
  if (!tick) {
    return snapshot.config.mode === "dry_run"
      ? "Ready for dry-run tick"
      : "No tick evaluated yet";
  }
  const time = formatClockTime(tick.evaluatedAt);
  if (tick.dryRun) {
    return `Last tick ${time} · planned ${tick.actions.length}, changed nothing`;
  }
  const dispatches = tick.actions.filter((item) => item.action.startsWith("dispatch_")).length;
  const waits = tick.actions.length - dispatches;
  return `Last tick ${time} · ${dispatches} ${dispatches === 1 ? "dispatch" : "dispatches"}, ${waits} ${waits === 1 ? "wait" : "waits"}`;
}

function formatIssueNextLine(
  issue: FactoryDeliveryLoopIssueInput,
  planned: FactoryDeliveryLoopPlannedAction | undefined,
  dryRun: boolean,
): string {
  if (planned) {
    const verb = dryRun ? planned.dryRunLabel : planned.label;
    return `${verb}: ${planned.reason}`;
  }
  if (issue.state === "done") return "Merged · completed";
  if (issue.state === "requires_human") return "Escalated · waiting for human";
  return "Waiting for next tick";
}

function CapMeterRow(props: {
  label: string;
  used: number;
  cap: number;
  refunded: number;
  editing: boolean;
  disabled: boolean;
  onChangeCap: (next: number) => void;
}) {
  const near = props.used >= props.cap - 1 && props.used < props.cap;
  const hit = props.used >= props.cap;
  const cellCount = Math.min(Math.max(props.cap, 1), 25);
  const clampedUsed = Math.min(Math.max(props.used, 0), props.cap);
  const filledCells = props.cap > cellCount
    ? clampedUsed === 0
      ? 0
      : clampedUsed >= props.cap
        ? cellCount
        : Math.max(
          1,
          Math.min(
            Math.max(1, cellCount - 1),
            Math.round((clampedUsed / props.cap) * cellCount),
          ),
        )
    : clampedUsed;
  const remainingCells = Math.max(0, cellCount - filledCells);
  const refundedCells = props.cap > cellCount
    ? props.refunded > 0 && remainingCells > 0
      ? Math.max(1, Math.min(remainingCells, Math.round((props.refunded / props.cap) * cellCount)))
      : 0
    : Math.min(remainingCells, Math.max(0, props.refunded));
  const cells = Array.from({ length: cellCount }, (_, index) => index);
  const valueText = `${props.used} of ${props.cap}${props.refunded > 0 ? `, ${props.refunded} refunded` : ""}${hit ? ", escalates" : ""}`;

  return (
    <div className="factory-dl-cap" data-near={near} data-hit={hit}>
      <span className="factory-dl-cap__k">{props.label}</span>
      {props.editing ? (
        <span className="factory-dl-cap__step" role="group" aria-label={`${props.label} cap`}>
          <button
            type="button"
            aria-label={`Lower ${props.label} cap`}
            disabled={props.disabled || props.cap <= 1}
            onClick={() => props.onChangeCap(Math.max(1, props.cap - 1))}
          >
            −
          </button>
          <span aria-live="polite">{props.cap}</span>
          <button
            type="button"
            aria-label={`Raise ${props.label} cap`}
            disabled={props.disabled || props.cap >= 200}
            onClick={() => props.onChangeCap(Math.min(200, props.cap + 1))}
          >
            +
          </button>
        </span>
      ) : (
        <span className="factory-dl-cap__v">
          {props.used} / {props.cap}
          {hit ? " · escalates" : ""}
        </span>
      )}
      <span
        className="factory-dl-cap__bar"
        role="meter"
        aria-label={props.label}
        aria-valuemin={0}
        aria-valuemax={props.cap}
        aria-valuenow={props.used}
        aria-valuetext={valueText}
      >
        {cells.map((index) => (
          <i
            key={index}
            data-on={index < filledCells}
            data-refund={index >= filledCells && index < filledCells + refundedCells}
          />
        ))}
      </span>
    </div>
  );
}

function DeliveryLoopIssueCard(props: {
  issue: FactoryDeliveryLoopIssueInput;
  planned?: FactoryDeliveryLoopPlannedAction;
  observedAt?: number;
  dryRun: boolean;
  selected: boolean;
  onSelect: (issueId: string) => void;
}) {
  const { issue, planned } = props;
  const col = mapDeliveryStateToColumn(issue.state);
  const showPreflight = (col === "backlog" || col === "todo") && issue.preflightStatus !== "none";
  const preflight = showPreflight && issue.preflightStatus !== "none"
    ? PREFLIGHT_BADGE[issue.preflightStatus]
    : undefined;
  const openBlockers = issue.blockedBy.filter((item) => !FACTORY_DELIVERY_LOOP_TERMINAL_STATES.has(item.state));
  const disarmed = Boolean(issue.autoMergeDisarmed || planned?.disarmAutoMerge);
  const escalated = issue.state === "requires_human";
  // Stable per loop read, so the chip's memo holds when another card is selected.
  const prSummary = useMemo(() => (issue.pr ? deliveryLoopPrSummary(issue.pr) : undefined), [issue.pr]);

  // The select button covers the title; the PR chip above it is its own
  // control, and other clicks on the card select it.
  return (
    <div
      className="factory-dl-issue"
      data-selected={props.selected || undefined}
      onClick={(event) => {
        if (!isFactoryCardControlClick(event)) props.onSelect(issue.id);
      }}
    >
      <span className="factory-dl-issue__id">
        <span>{issue.key}</span>
        {issue.pr ? (
          <FactoryPrChip
            url={issue.pr.url}
            number={issue.pr.number}
            title={issue.pr.title}
            summary={prSummary}
            observedAt={props.observedAt}
          />
        ) : null}
      </span>
      <button
        type="button"
        className="factory-dl-issue__open"
        aria-pressed={props.selected}
        aria-label={`${issue.key} ${issue.title}`}
        onClick={() => props.onSelect(issue.id)}
      >
        <span className="factory-dl-issue__title">{issue.title}</span>
      </button>
      {preflight || openBlockers.length > 0 || disarmed || escalated || planned?.cycleDetected ? (
        <span className="factory-dl-issue__chips">
          {preflight ? (
            <span className="factory-dl-chip" data-tone={preflight.tone}>
              {preflight.tone === "success" ? <CheckIcon size={12} /> : preflight.tone === "info" ? <ClockIcon size={12} /> : <BanIcon size={12} />}
              <span className="factory-dl-chip__text">{preflight.label}</span>
            </span>
          ) : null}
          {openBlockers.map((blocker) => (
            <span key={blocker.key} className="factory-dl-chip" data-tone="quiet">
              <BanIcon size={12} />
              <span className="factory-dl-chip__text">Blocked by {blocker.key}</span>
            </span>
          ))}
          {planned?.cycleDetected ? (
            <span className="factory-dl-chip" data-tone="warning">
              <BanIcon size={12} />
              <span className="factory-dl-chip__text">Blocking cycle</span>
            </span>
          ) : null}
          {disarmed ? (
            <span className="factory-dl-chip" data-tone="warning">
              <ShieldIcon size={12} />
              <span className="factory-dl-chip__text">Auto-merge disarmed</span>
            </span>
          ) : null}
          {escalated ? (
            <span className="factory-dl-chip" data-tone="accent">
              <UserIcon size={12} />
              <span className="factory-dl-chip__text">Escalated</span>
            </span>
          ) : null}
        </span>
      ) : null}
      <span className="factory-dl-issue__next">
        {formatIssueNextLine(issue, planned, props.dryRun)}
      </span>
    </div>
  );
}

export type FactorySurfaceMode = "board" | "policy" | "delivery_loop";

export type FactoryDeliveryLoopCommandOutcome =
  | { ok: true; snapshot: FactoryDeliveryLoopSnapshot }
  | { ok: false; error: string };

const DELIVERY_LOOP_IPC_CONCURRENCY = 2;

export function FactoryDeliveryLoopPlanTable(props: {
  actions: readonly FactoryDeliveryLoopPlannedAction[];
  dryRun: boolean;
}) {
  const { actions, dryRun } = props;
  return (
    <div className="factory-dl-scroll-x">
      <table className="factory-dl-plan">
        <thead>
          <tr>
            <th>Issue</th>
            <th>Action</th>
            <th>Reason</th>
          </tr>
        </thead>
        <tbody>
          {actions.map((row) => {
            const isDispatch = row.action.startsWith("dispatch_") && !row.deferredByTickCap;
            const isHold = row.action === "hold" || row.action === "escalate" || row.action === "cancel_task";
            const tone = isDispatch ? "dispatch" : isHold ? "hold" : "wait";
            return (
              <tr key={row.issueId}>
                <td>{row.issueKey}</td>
                <td className="factory-dl-plan__act" data-tone={tone}>
                  {dryRun ? row.dryRunLabel : row.label}
                </td>
                <td className="factory-dl-plan__why">{row.reason}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function useFactoryDeliveryLoops(options: {
  command?: (request: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopSnapshot>;
  projectKeys: readonly string[];
  linearTeamByProject?: Readonly<Record<string, string | undefined>>;
  refreshNonce: number;
  refreshOnSync?: boolean;
  onReadSuccess?: (projectKey: string, observedAt: number) => void;
  onReadFailure?: (projectKey: string, error: string) => void;
}): {
  snapshotsByProject: Readonly<Record<string, FactoryDeliveryLoopSnapshot | undefined>>;
  snapshots: FactoryDeliveryLoopSnapshot[];
  busy: boolean;
  error?: string;
  runCommand: (cmd: FactoryDeliveryLoopCommand) => Promise<boolean>;
  runCommandResult: (cmd: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopCommandOutcome>;
} {
  const {
    command,
    projectKeys,
    linearTeamByProject,
    refreshNonce,
    refreshOnSync,
    onReadSuccess,
    onReadFailure,
  } = options;
  const [snapshotsByProject, setSnapshotsByProject] = useState<
    Record<string, FactoryDeliveryLoopSnapshot | undefined>
  >({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const fetchedSignatureByKeyRef = useRef<Map<string, string>>(new Map());
  const projectSeqRef = useRef<Map<string, number>>(new Map());
  const inFlightCommandsRef = useRef(0);
  const sessionRef = useRef(0);
  const linearTeamByProjectRef = useRef(linearTeamByProject);
  linearTeamByProjectRef.current = linearTeamByProject;
  const onReadSuccessRef = useRef(onReadSuccess);
  onReadSuccessRef.current = onReadSuccess;
  const onReadFailureRef = useRef(onReadFailure);
  onReadFailureRef.current = onReadFailure;

  const nextProjectSeq = useCallback((projectKey: string): number => {
    const next = (projectSeqRef.current.get(projectKey) ?? 0) + 1;
    projectSeqRef.current.set(projectKey, next);
    return next;
  }, []);

  const projectKeysSignature = projectKeys.join("\0");
  const stableProjectKeys = useMemo(
    () => (projectKeysSignature ? projectKeysSignature.split("\0") : []),
    [projectKeysSignature],
  );
  const teamSignature = useMemo(
    () => stableProjectKeys.map((key) => `${key}=${linearTeamByProject?.[key] ?? ""}`).join("\0"),
    [linearTeamByProject, stableProjectKeys],
  );

  useEffect(() => {
    fetchedSignatureByKeyRef.current.clear();
  }, [command]);

  useEffect(() => {
    if (!command || stableProjectKeys.length === 0) {
      fetchedSignatureByKeyRef.current.clear();
      for (const key of projectSeqRef.current.keys()) {
        nextProjectSeq(key);
      }
      setSnapshotsByProject({});
      setError(undefined);
      return;
    }
    const activeSet = new Set(stableProjectKeys);
    for (const cachedKey of fetchedSignatureByKeyRef.current.keys()) {
      if (!activeSet.has(cachedKey)) {
        fetchedSignatureByKeyRef.current.delete(cachedKey);
        nextProjectSeq(cachedKey);
      }
    }
    setSnapshotsByProject((prev) => {
      let pruned = false;
      for (const key of Object.keys(prev)) {
        if (!activeSet.has(key)) {
          pruned = true;
          break;
        }
      }
      if (!pruned) return prev;
      const next: Record<string, FactoryDeliveryLoopSnapshot | undefined> = {};
      for (const key of stableProjectKeys) {
        if (prev[key] !== undefined) next[key] = prev[key];
      }
      return next;
    });
    const pending: Array<{ projectKey: string; linearTeamKey?: string; signature: string; seq: number }> = [];
    for (const projectKey of stableProjectKeys) {
      const linearTeamKey = linearTeamByProjectRef.current?.[projectKey];
      const signature = `${refreshNonce}:${refreshOnSync ? "sync" : "cache"}:${linearTeamKey ?? ""}`;
      if (fetchedSignatureByKeyRef.current.get(projectKey) === signature) continue;
      fetchedSignatureByKeyRef.current.set(projectKey, signature);
      pending.push({ projectKey, linearTeamKey, signature, seq: nextProjectSeq(projectKey) });
    }
    if (pending.length === 0) return;

    const session = ++sessionRef.current;
    let active = true;
    let cursor = 0;
    const committedKeys = new Set<string>();
    const concurrency = Math.min(DELIVERY_LOOP_IPC_CONCURRENCY, pending.length);

    const worker = async () => {
      while (active && cursor < pending.length) {
        const entry = pending[cursor++]!;
        try {
          const result = await command({
            action: "snapshot",
            projectKey: entry.projectKey,
            ...(entry.linearTeamKey ? { linearTeamKey: entry.linearTeamKey } : {}),
            ...(refreshOnSync ? { refresh: true } : {}),
          });
          if (!active || sessionRef.current !== session) return;
          if (projectSeqRef.current.get(entry.projectKey) !== entry.seq) {
            committedKeys.add(entry.projectKey);
            continue;
          }
          committedKeys.add(entry.projectKey);
          setSnapshotsByProject((prev) => ({ ...prev, [entry.projectKey]: result }));
          setError(undefined);
          onReadSuccessRef.current?.(entry.projectKey, result.lastTick?.evaluatedAt ?? Date.now());
        } catch (cause) {
          if (fetchedSignatureByKeyRef.current.get(entry.projectKey) === entry.signature) {
            fetchedSignatureByKeyRef.current.delete(entry.projectKey);
          }
          if (active && sessionRef.current === session && projectSeqRef.current.get(entry.projectKey) === entry.seq) {
            const message = cause instanceof Error ? cause.message : "Could not read delivery loop.";
            onReadFailureRef.current?.(entry.projectKey, message);
          }
        }
      }
    };

    void Promise.all(Array.from({ length: concurrency }, worker));
    return () => {
      active = false;
      for (const entry of pending) {
        if (
          !committedKeys.has(entry.projectKey)
          && fetchedSignatureByKeyRef.current.get(entry.projectKey) === entry.signature
        ) {
          fetchedSignatureByKeyRef.current.delete(entry.projectKey);
        }
      }
    };
  }, [command, nextProjectSeq, refreshNonce, refreshOnSync, stableProjectKeys, teamSignature]);

  const runCommandResult = useCallback(async (cmd: FactoryDeliveryLoopCommand): Promise<FactoryDeliveryLoopCommandOutcome> => {
    if (!command || !cmd.projectKey) {
      return { ok: false, error: "Delivery loop is not available for this project." };
    }
    const requestedKey = cmd.projectKey;
    const seq = nextProjectSeq(requestedKey);
    inFlightCommandsRef.current += 1;
    setBusy(true);
    setError(undefined);
    try {
      let next = await command(cmd);
      if (
        refreshOnSync
        && (cmd.action === "set_trackers" || cmd.action === "set_linear_team" || cmd.action === "set_linear_scope")
      ) {
        const refreshTeamKey = cmd.action === "set_linear_team"
          ? cmd.linearTeamKey
          : linearTeamByProjectRef.current?.[requestedKey];
        try {
          next = await command({
            action: "snapshot",
            projectKey: requestedKey,
            ...(refreshTeamKey ? { linearTeamKey: refreshTeamKey } : {}),
            refresh: true,
          });
        } catch {
          // Keep the saved tracker configuration snapshot if read-only refresh fails.
        }
      }
      if (projectSeqRef.current.get(requestedKey) === seq) {
        setSnapshotsByProject((prev) => ({ ...prev, [requestedKey]: next }));
      }
      return { ok: true, snapshot: next };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not update delivery loop.";
      if (projectSeqRef.current.get(requestedKey) === seq) {
        setError(message);
      }
      return { ok: false, error: message };
    } finally {
      inFlightCommandsRef.current = Math.max(0, inFlightCommandsRef.current - 1);
      if (inFlightCommandsRef.current === 0) {
        setBusy(false);
      }
    }
  }, [command, nextProjectSeq, refreshOnSync]);

  const runCommand = useCallback(async (cmd: FactoryDeliveryLoopCommand): Promise<boolean> => {
    const result = await runCommandResult(cmd);
    return result.ok;
  }, [runCommandResult]);

  const snapshots = useMemo(() => {
    const list: FactoryDeliveryLoopSnapshot[] = [];
    for (const projectKey of stableProjectKeys) {
      const snap = snapshotsByProject[projectKey];
      if (snap && snap.projectKey === projectKey) list.push(snap);
    }
    return list;
  }, [snapshotsByProject, stableProjectKeys]);

  return { snapshotsByProject, snapshots, busy, error, runCommand, runCommandResult };
}

export function useFactoryDeliveryLoop(options: {
  command?: (request: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopSnapshot>;
  projectKey?: string;
  linearTeamKey?: string;
  refreshNonce: number;
  refreshOnSync?: boolean;
  onReadSuccess?: (projectKey: string, observedAt: number) => void;
  onReadFailure?: (projectKey: string, error: string) => void;
}): {
  snapshot?: FactoryDeliveryLoopSnapshot;
  busy: boolean;
  stale: boolean;
  error?: string;
  runCommand: (cmd: FactoryDeliveryLoopCommand) => Promise<boolean>;
  runCommandResult: (cmd: FactoryDeliveryLoopCommand) => Promise<FactoryDeliveryLoopCommandOutcome>;
} {
  const { command, projectKey, linearTeamKey, refreshNonce, refreshOnSync, onReadSuccess, onReadFailure } = options;
  const [snapshot, setSnapshot] = useState<FactoryDeliveryLoopSnapshot>();
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState<string>();
  const activeKeyRef = useRef(projectKey);
  activeKeyRef.current = projectKey;
  const onReadSuccessRef = useRef(onReadSuccess);
  onReadSuccessRef.current = onReadSuccess;
  const onReadFailureRef = useRef(onReadFailure);
  onReadFailureRef.current = onReadFailure;

  useEffect(() => {
    if (!command || !projectKey) {
      setSnapshot(undefined);
      setStale(false);
      setError(undefined);
      return;
    }
    let active = true;
    const requestedKey = projectKey;
    void command({
      action: "snapshot",
      projectKey: requestedKey,
      ...(linearTeamKey ? { linearTeamKey } : {}),
      ...(refreshOnSync ? { refresh: true } : {}),
    }).then(
      (result) => {
        if (!active || activeKeyRef.current !== requestedKey) return;
        setSnapshot(result);
        setStale(false);
        setError(undefined);
        onReadSuccessRef.current?.(requestedKey, result.lastTick?.evaluatedAt ?? Date.now());
      },
      (cause) => {
        if (!active || activeKeyRef.current !== requestedKey) return;
        // Preserve the last good snapshot on failure and mark it stale (DESIGN_SPEC §5.3).
        const message = cause instanceof Error ? cause.message : "Could not read delivery loop.";
        setStale(true);
        setError(message);
        onReadFailureRef.current?.(requestedKey, message);
      },
    );
    return () => { active = false; };
  }, [command, projectKey, linearTeamKey, refreshNonce, refreshOnSync]);

  const runCommandResult = useCallback(async (cmd: FactoryDeliveryLoopCommand): Promise<FactoryDeliveryLoopCommandOutcome> => {
    if (!command || !projectKey) return { ok: false, error: "Delivery loop is not available for this project." };
    const requestedKey = projectKey;
    setBusy(true);
    setError(undefined);
    try {
      let next = await command(cmd);
      if (
        refreshOnSync
        && (cmd.action === "set_trackers" || cmd.action === "set_linear_team" || cmd.action === "set_linear_scope")
        && activeKeyRef.current === requestedKey
      ) {
        const refreshTeamKey = cmd.action === "set_linear_team" ? cmd.linearTeamKey : linearTeamKey;
        try {
          next = await command({
            action: "snapshot",
            projectKey: requestedKey,
            ...(refreshTeamKey ? { linearTeamKey: refreshTeamKey } : {}),
            refresh: true,
          });
        } catch {
          // Keep the saved tracker configuration snapshot if read-only refresh fails.
        }
      }
      if (activeKeyRef.current === requestedKey) {
        setSnapshot(next);
      }
      return { ok: true, snapshot: next };
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Could not update delivery loop.";
      if (activeKeyRef.current === requestedKey) {
        setError(message);
      }
      return { ok: false, error: message };
    } finally {
      if (activeKeyRef.current === requestedKey) {
        setBusy(false);
      }
    }
  }, [command, linearTeamKey, projectKey, refreshOnSync]);

  const runCommand = useCallback(async (cmd: FactoryDeliveryLoopCommand): Promise<boolean> => {
    const result = await runCommandResult(cmd);
    return result.ok;
  }, [runCommandResult]);

  const matched = snapshot && projectKey && snapshot.projectKey === projectKey ? snapshot : undefined;
  return { snapshot: matched, busy, stale, error, runCommand, runCommandResult };
}

export function FactoryDeliveryLoopPanel(props: {
  projectLabel: string;
  snapshot: FactoryDeliveryLoopSnapshot;
  busy?: boolean;
  error?: string;
  onCommand: (command: FactoryDeliveryLoopCommand) => Promise<boolean | void> | boolean | void;
}) {
  const { snapshot, onCommand } = props;
  const { config, issues, lastTick } = snapshot;
  const busy = Boolean(props.busy);

  const linearScope = {
    linearTeamKey: config.linearTeamKey ?? null,
    linearProjectId: config.linearProjectId ?? null,
  };
  // An unconnected Linear has no lists to read and no scope to edit.
  const linearEnabled = resolveFactoryTrackerAvailability(snapshot).linear
    && (config.enabledTrackers?.includes("linear") ?? true);
  const linearDraft = useLinearScopeDraft(snapshot.projectKey, linearScope, (next) => {
    const teamChanged = next.linearTeamKey !== linearScope.linearTeamKey;
    void onCommand({
      action: "set_linear_scope",
      projectKey: snapshot.projectKey,
      ...(teamChanged ? { linearTeamKey: next.linearTeamKey } : {}),
      ...(teamChanged || next.linearProjectId !== linearScope.linearProjectId ? { linearProjectId: next.linearProjectId } : {}),
    });
  });
  const linearOptions = useLinearScopeOptions(linearEnabled, linearDraft.selection.linearTeamKey);
  const linearProjectName = (!linearDraft.awaitingProject
    ? resolveLinearProjectOption(config.linearProjectId, linearOptions)?.name
    : undefined) ?? config.linearProjectId;
  const scopeControls = linearEnabled ? (
    <div className="factory-loop-card__scope-note">
      <FactoryLinearScopeFields selection={linearDraft.selection} options={linearOptions} disabled={busy}
        awaitingProject={linearDraft.awaitingProject} onTeamChange={linearDraft.changeTeam} onChange={linearDraft.save} />
      {!linearDraft.awaitingProject && linearScope.linearTeamKey && isWholeTeamScope(linearScope, linearOptions) ? (
        <FactoryLinearScopeWarning teamKey={linearScope.linearTeamKey} />
      ) : null}
    </div>
  ) : null;
  // Jira controls exist only on a machine with an Atlassian Rovo MCP connection.
  const atlassianEnabled = isAtlassianConfigured(snapshot) && (config.enabledTrackers?.includes("atlassian") ?? true);
  const atlassianScope = atlassianScopeFromSnapshot(snapshot);
  const atlassianOptions = useAtlassianScopeOptions(atlassianEnabled, atlassianScope.atlassianSite);
  const atlassianControls = atlassianEnabled ? (
    <div className="factory-loop-card__scope-note">
      <FactoryAtlassianScopeFields selection={atlassianScope} options={atlassianOptions} disabled={busy}
        onChange={(next) => {
          const changes = atlassianScopeChanges(atlassianScope, next);
          if (changes) void onCommand({ action: "set_atlassian_scope", projectKey: snapshot.projectKey, ...changes });
        }} />
      <FactoryAtlassianPrdBadge scope={snapshot.atlassianPrdScope} />
      {snapshot.atlassianIssueCounts && config.atlassianProjectKey ? (
        <span className="factory-atlassian-counts">
          Connected to Jira {config.atlassianProjectKey}: {formatAtlassianIssueCounts(snapshot.atlassianIssueCounts)}
        </span>
      ) : null}
    </div>
  ) : null;

  const [selectedIssueId, setSelectedIssueId] = useState<string | undefined>(() => {
    const preferred = issues.find((item) => item.state === "requires_human")
      ?? issues.find((item) => item.autoMergeDisarmed)
      ?? issues[0];
    return preferred?.id;
  });
  const [editingCaps, setEditingCaps] = useState(false);
  const [addingLogin, setAddingLogin] = useState(false);
  const [loginInput, setLoginInput] = useState("");
  const [loginError, setLoginError] = useState("");

  const savedCaps = useMemo<CapDraftFields>(() => ({
    implement: config.caps.implement,
    ciFix: config.caps.ciFix,
    reviewFix: config.caps.reviewFix,
    mergeQueueFix: config.caps.mergeQueueFix,
    noCiTicks: config.caps.noCiTicks,
    totalAttempts: config.caps.totalAttempts,
    infraFailures: config.caps.infraFailures,
  }), [
    config.caps.implement,
    config.caps.ciFix,
    config.caps.reviewFix,
    config.caps.mergeQueueFix,
    config.caps.noCiTicks,
    config.caps.totalAttempts,
    config.caps.infraFailures,
  ]);
  const capsDraft = useSettingsDraft<CapDraftFields>(savedCaps);

  const plannedByIssueId = useMemo(() => {
    const map = new Map<string, FactoryDeliveryLoopPlannedAction>();
    for (const action of lastTick?.actions ?? []) {
      map.set(action.issueId, action);
    }
    return map;
  }, [lastTick?.actions]);

  const issuesByColumn = useMemo(() => {
    const map = new Map<string, FactoryDeliveryLoopIssueInput[]>();
    for (const column of FACTORY_DELIVERY_LOOP_COLUMNS) {
      map.set(column.key, []);
    }
    for (const item of issues) {
      map.get(mapDeliveryStateToColumn(item.state))?.push(item);
    }
    return map;
  }, [issues]);

  if (!config.enrolled) {
    return (
      <section className="factory-dl-shell" aria-label="Delivery loop">
        <div className="factory-dl factory-dl--empty">
          <div className="factory-dl__main">
            <div className="factory-dl-empty">
              <h2>Run issues to merged PRs for {props.projectLabel}</h2>
              <p>
                Factory picks up a Linear issue only after someone on the team releases it, then builds, fixes and lands it inside the budgets you set. Nothing in Backlog changes state on its own.
              </p>
              <ol>
                <li>Release an issue by moving it from Backlog to Todo, or by adding the <code>{config.releaseLabel}</code> label.</li>
                <li>Each tick takes at most one action per issue and keeps one live task per issue.</li>
                <li>When a budget runs out, the issue moves to Requires human with its attempt log.</li>
              </ol>
              {props.error ? <p className="factory-warning" role="alert">{props.error}</p> : null}
              {scopeControls}
              {atlassianControls}
              <div className="factory-dl-empty__actions">
                <button
                  type="button"
                  className="button button--primary"
                  disabled={busy}
                  onClick={() => void onCommand({
                    action: "enroll",
                    projectKey: snapshot.projectKey,
                  })}
                >
                  Enroll in dry run
                </button>
                <span className="factory-context">Dry run plans each tick and changes nothing.</span>
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const selectedIssue = issues.find((item) => item.id === selectedIssueId) ?? issues[0];
  const selectedPlanned = selectedIssue ? plannedByIssueId.get(selectedIssue.id) : undefined;
  const attempts = selectedIssue?.attempts;
  const hasAttempts = Boolean(
    attempts
    && (attempts.total > 0 || attempts.infra > 0 || attempts.failureLog.length > 0),
  );
  const dryRun = config.mode === "dry_run";
  const liveAvailable = snapshot.liveExecutionAvailable;
  const disarmedInfo = selectedIssue?.autoMergeDisarmed ?? selectedPlanned?.autoMergeDisarmed;
  const latestUntrustedComment: FactoryDeliveryLoopQuotedComment | undefined = (
    selectedPlanned?.quotedUntrustedComments[0]
    ?? selectedIssue?.untrustedComments?.[0]
    ?? lastTick?.actions.find((item) => item.quotedUntrustedComments.length > 0)?.quotedUntrustedComments[0]
  );

  async function saveCaps() {
    if (!capsDraft.dirty) {
      setEditingCaps(false);
      return;
    }
    try {
      const ok = await onCommand({
        action: "update_caps",
        projectKey: snapshot.projectKey,
        caps: {
          implement: capsDraft.values.implement,
          ciFix: capsDraft.values.ciFix,
          reviewFix: capsDraft.values.reviewFix,
          mergeQueueFix: capsDraft.values.mergeQueueFix,
          noCiTicks: capsDraft.values.noCiTicks,
          totalAttempts: capsDraft.values.totalAttempts,
          infraFailures: capsDraft.values.infraFailures,
        },
      });
      if (ok === false) return;
    } catch {
      return;
    }
    capsDraft.discard();
    setEditingCaps(false);
  }

  function cancelCapsEdit() {
    capsDraft.discard();
    setEditingCaps(false);
  }

  async function submitOwnerLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = loginInput.trim().replace(/^@/, "");
    if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(cleaned)) {
      setLoginError("Enter a valid GitHub login (letters, digits, or hyphens).");
      return;
    }
    setLoginError("");
    try {
      const ok = await onCommand({
        action: "add_owner_login",
        projectKey: snapshot.projectKey,
        login: cleaned,
      });
      if (ok === false) return;
    } catch {
      return;
    }
    setLoginInput("");
    setAddingLogin(false);
  }

  return (
    <section className="factory-dl-shell" aria-label="Delivery loop">
      <div className="factory-dl">
        <div className="factory-dl__main">
          {props.error ? <p className="factory-warning" role="alert">{props.error}</p> : null}

          {scopeControls}
          {atlassianControls}
          <div className="factory-dl-enroll">
            <div>
              <h2>
                Delivery loop
                {config.linearTeamKey ? ` · Linear ${config.linearTeamKey}${linearProjectName ? ` / ${linearProjectName}` : " (whole team)"}` : ""}
                {atlassianEnabled && config.atlassianProjectKey ? ` · Jira ${config.atlassianProjectKey}` : ""}
              </h2>
              <p>
                {liveAvailable ? (
                  <>
                    Issues enter only when a person moves them from <strong>Backlog</strong> to <strong>Todo</strong>. One action per issue per tick, every {Math.max(1, Math.round(config.tickIntervalMs / 60_000))} minutes.
                  </>
                ) : (
                  <>
                    Issues enter only when a person moves them from <strong>Backlog</strong> to <strong>Todo</strong>. Dry-run preview evaluates one action per issue per tick; background sync and live dispatch are not yet wired.
                  </>
                )}
              </p>
            </div>
            <div className="factory-dl-enroll__controls">
              <div className="factory-view-switch" role="group" aria-label="Loop mode">
                <button
                  type="button"
                  className="factory-view-switch__button"
                  aria-pressed={dryRun}
                  disabled={busy}
                  onClick={() => {
                    if (!dryRun) {
                      void onCommand({ action: "set_mode", projectKey: snapshot.projectKey, mode: "dry_run" });
                    }
                  }}
                >
                  Dry run
                </button>
                <button
                  type="button"
                  className="factory-view-switch__button"
                  aria-pressed={!dryRun}
                  disabled={busy || !liveAvailable}
                  title={!liveAvailable ? "Live execution is unavailable until Linear/GitHub sync and dispatch ports are wired." : undefined}
                  onClick={() => {
                    if (dryRun && liveAvailable) {
                      void onCommand({ action: "set_mode", projectKey: snapshot.projectKey, mode: "live" });
                    }
                  }}
                >
                  Live
                </button>
              </div>
              <button
                type="button"
                className="factory-dl-switch"
                role="switch"
                aria-checked={config.enrolled}
                disabled={busy}
                onClick={() => void onCommand({
                  action: "set_enrolled",
                  projectKey: snapshot.projectKey,
                  enrolled: !config.enrolled,
                })}
              >
                <span className="factory-dl-switch__track" aria-hidden="true" />
                Enrolled
              </button>
            </div>
            <div className="factory-dl-enroll__row">
              <span>
                Release gate: <strong className="factory-dl-strong">Backlog → Todo</strong> or label <code>{config.releaseLabel}</code>
              </span>
              <button
                type="button"
                className="factory-dl-switch"
                role="switch"
                aria-checked={config.preflightEnabled}
                disabled={busy}
                onClick={() => void onCommand({
                  action: "set_preflight",
                  projectKey: snapshot.projectKey,
                  enabled: !config.preflightEnabled,
                })}
              >
                <span className="factory-dl-switch__track" aria-hidden="true" />
                One-shot pre-flight comment on new Backlog issues
              </button>
              <span>{formatTickSummary(snapshot)}</span>
            </div>
          </div>

          {dryRun ? (
            <div className="factory-dl-callout" data-tone="info" role="status">
              <InfoIcon size={14} />
              <span>
                {liveAvailable ? (
                  <>
                    <strong>Dry run.</strong> The loop reads Linear and GitHub and writes the plan below. It dispatches nothing, comments nothing and changes no issue state.
                  </>
                ) : (
                  <>
                    <strong>Dry run only.</strong> Live dispatch and automatic Linear/GitHub background ticks are not yet wired; this view previews each tick without changing external state.
                  </>
                )}
              </span>
            </div>
          ) : null}

          <div className="factory-dl-flow" role="list" aria-label="Issues by state">
            {FACTORY_DELIVERY_LOOP_COLUMNS.map((column) => {
              const items = issuesByColumn.get(column.key) ?? [];
              return (
                <div className="factory-dl-flow__col" key={column.key} role="listitem">
                  <div className="factory-dl-flow__h" data-gate={column.gate ? "true" : "false"}>
                    <span>{column.label}</span>
                    <span className="factory-dl-num">{items.length}</span>
                  </div>
                  {items.map((item) => (
                    <DeliveryLoopIssueCard
                      key={item.id}
                      issue={item}
                      planned={plannedByIssueId.get(item.id)}
                      observedAt={lastTick?.evaluatedAt}
                      dryRun={dryRun}
                      selected={selectedIssue?.id === item.id}
                      onSelect={setSelectedIssueId}
                    />
                  ))}
                </div>
              );
            })}
          </div>

          <section className="factory-dl-sect" aria-labelledby="factory-dl-plan-h">
            <div className="factory-dl-sect__h">
              <h3 id="factory-dl-plan-h">
                {dryRun
                  ? "Next tick plan · dry run"
                  : lastTick
                    ? `Next tick · ${formatClockTime(lastTick.evaluatedAt + config.tickIntervalMs)}`
                    : "Next tick plan"}
              </h3>
              <span className="factory-dl-sect__aside">one action per issue · live task fence</span>
            </div>
            {lastTick && lastTick.actions.length > 0 ? (
              <FactoryDeliveryLoopPlanTable actions={lastTick.actions} dryRun={dryRun} />
            ) : (
              <p className="factory-context">No issues are queued for the next tick yet.</p>
            )}
          </section>
        </div>

        <aside className="factory-dl__side" aria-label="Selected issue details">
          <section className="factory-dl-sect" aria-labelledby="factory-dl-budgets-h">
            <div className="factory-dl-sect__h">
              <h3 id="factory-dl-budgets-h">
                Budgets{selectedIssue ? ` · ${selectedIssue.key}` : ""}
              </h3>
              {editingCaps ? (
                <div className="factory-dl-sect__actions">
                  <button
                    type="button"
                    className="button button--primary factory-dl-btn-sm"
                    disabled={busy || !capsDraft.dirty}
                    onClick={() => void saveCaps()}
                  >
                    Save caps
                  </button>
                  <button
                    type="button"
                    className="button button--secondary factory-dl-btn-sm"
                    disabled={busy}
                    onClick={cancelCapsEdit}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="factory-toolbar-button factory-dl-btn-sm factory-dl-sect__aside-btn"
                  aria-pressed={editingCaps}
                  disabled={busy}
                  onClick={() => setEditingCaps(true)}
                >
                  Edit caps
                </button>
              )}
            </div>

            {editingCaps || (selectedIssue && attempts && hasAttempts) ? (
              <>
                <div className="factory-dl-caps">
                  {CAP_ROWS.map((row) => (
                    <CapMeterRow
                      key={row.key}
                      label={row.label}
                      used={attempts ? attempts[row.attemptKey] : 0}
                      cap={capsDraft.values[row.key]}
                      refunded={attempts && row.refundKey ? (attempts.refundedBy[row.refundKey] ?? 0) : 0}
                      editing={editingCaps}
                      disabled={busy}
                      onChangeCap={(value) => capsDraft.set(row.key, value)}
                    />
                  ))}
                </div>
                <div className="factory-dl-caps factory-dl-caps--infra">
                  <CapMeterRow
                    label="Infra failures (separate budget)"
                    used={attempts?.infra ?? 0}
                    cap={capsDraft.values.infraFailures}
                    refunded={0}
                    editing={editingCaps}
                    disabled={busy}
                    onChangeCap={(value) => capsDraft.set("infraFailures", value)}
                  />
                  <span className="factory-dl-muted-note">
                    {(attempts?.refundedTotal ?? 0) > 0
                      ? `${attempts!.refundedTotal} functional ${attempts!.refundedTotal === 1 ? "attempt" : "attempts"} refunded. `
                      : ""}
                    Auth errors, rate limits, exhausted credits, and crashes under 3 minutes with no progress count here instead.
                  </span>
                </div>
                {attempts && attempts.failureLog.length > 0 ? (
                  <ul className="factory-dl-log" aria-label="Failure classification">
                    {attempts.failureLog.map((entry, idx) => (
                      <li key={`${entry.taskId ?? entry.at}-${idx}`}>
                        <span className="factory-dl-mono">{formatClockTime(entry.at)}</span>
                        <span>
                          {entry.reason} ·{" "}
                          <strong className="factory-dl-cls" data-cls={entry.classification}>
                            {entry.classification}
                          </strong>
                          {entry.refundedCategory ? ` · refunded ${formatCategoryLabel(entry.refundedCategory)}` : ""}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </>
            ) : (
              <p className="factory-context">No attempts yet. Budgets start counting at the first dispatch.</p>
            )}
          </section>

          <section className="factory-dl-sect" aria-labelledby="factory-dl-automerge-h">
            <div className="factory-dl-sect__h">
              <h3 id="factory-dl-automerge-h">Auto-merge</h3>
            </div>
            {disarmedInfo ? (
              <div className="factory-dl-callout" data-tone="warning">
                <ShieldIcon size={14} />
                <span>
                  <strong>Disarmed on #{disarmedInfo.prNumber}.</strong>{" "}
                  Factory disarmed auto-merge before dispatching the fix. New head{" "}
                  <code>{disarmedInfo.currentHeadOid.slice(0, 7)}</code> must pass required CI and an independent agent review before it is re-armed.
                </span>
              </div>
            ) : selectedIssue?.pr?.autoMergeArmed ? (
              <div className="factory-dl-callout" data-tone="info">
                <ShieldIcon size={14} />
                <span>
                  <strong>Armed on #{selectedIssue.pr.number}.</strong>{" "}
                  Bound to exact head <code>{selectedIssue.pr.headOid.slice(0, 7)}</code>; disarmed automatically before any fix push.
                </span>
              </div>
            ) : (
              <p className="factory-context">
                Auto-merge arms only on an exact head that passed required CI, independent agent review, and trusted owner approval.
              </p>
            )}
          </section>

          <section className="factory-dl-sect" aria-labelledby="factory-dl-trusted-h">
            <div className="factory-dl-sect__h">
              <h3 id="factory-dl-trusted-h">Trusted reviewers</h3>
              <span className="factory-dl-sect__aside">can trigger fixes and approve</span>
            </div>
            <div className="factory-dl-allow">
              {config.ownerLogins.length === 0 ? (
                <>
                  <span className="factory-dl-chip">
                    <UserIcon size={12} />
                    <span className="factory-dl-chip__text">Repo owners</span>
                  </span>
                  <span className="factory-dl-chip">
                    <UserIcon size={12} />
                    <span className="factory-dl-chip__text">Org members</span>
                  </span>
                  <span className="factory-dl-chip">
                    <UserIcon size={12} />
                    <span className="factory-dl-chip__text">Collaborators</span>
                  </span>
                </>
              ) : (
                config.ownerLogins.map((login) => (
                  <span key={login} className="factory-dl-chip factory-dl-chip--mono">
                    <UserIcon size={12} />
                    <span className="factory-dl-chip__text">ownerLogins: {login}</span>
                    <button
                      type="button"
                      className="factory-dl-chip__remove"
                      aria-label={`Remove trusted reviewer ${login}`}
                      disabled={busy}
                      onClick={() => void onCommand({
                        action: "remove_owner_login",
                        projectKey: snapshot.projectKey,
                        login,
                      })}
                    >
                      <CloseIcon size={11} />
                    </button>
                  </span>
                ))
              )}
              {!addingLogin ? (
                <button
                  type="button"
                  className="factory-toolbar-button factory-dl-btn-sm"
                  disabled={busy}
                  onClick={() => {
                    setAddingLogin(true);
                    setLoginError("");
                  }}
                >
                  Add login
                </button>
              ) : null}
            </div>
            <p className="factory-dl-muted-note">
              {config.ownerLogins.length === 0
                ? "Default repository association trust is active. Adding a login restricts trust strictly to the listed accounts."
                : "Explicit allowlist active — only these logins can trigger fixes or approve. Remove all logins to restore repo owner, org member, and collaborator defaults."}
            </p>

            {addingLogin ? (
              <form className="factory-dl-add-login" onSubmit={(event) => void submitOwnerLogin(event)}>
                <label className="factory-sr" htmlFor="factory-dl-login-input">GitHub login</label>
                <input
                  id="factory-dl-login-input"
                  className="settings-input"
                  value={loginInput}
                  onChange={(event) => {
                    setLoginInput(event.target.value);
                    setLoginError("");
                  }}
                  placeholder="rivera-ops"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={40}
                />
                <button type="submit" className="button button--primary factory-dl-btn-sm" disabled={busy}>
                  Add
                </button>
                <button
                  type="button"
                  className="button button--secondary factory-dl-btn-sm"
                  disabled={busy}
                  onClick={() => {
                    setAddingLogin(false);
                    setLoginInput("");
                    setLoginError("");
                  }}
                >
                  Cancel
                </button>
                {loginError ? <span className="factory-warning" role="alert">{loginError}</span> : null}
              </form>
            ) : null}

            {latestUntrustedComment ? (
              <div className="factory-dl-quote">
                <div className="factory-dl-quote__meta">
                  @{latestUntrustedComment.authorLogin}
                  {latestUntrustedComment.prNumber !== undefined ? ` on #${latestUntrustedComment.prNumber}` : ""}
                  {" · not on the list · quoted as data, nothing dispatched"}
                </div>
                <div className="factory-dl-quote__body">“{latestUntrustedComment.quotedBody}”</div>
              </div>
            ) : (
              <p className="factory-context">
                External comments from accounts outside this list are quoted as read-only data and never dispatch a coder.
              </p>
            )}
          </section>
        </aside>
      </div>
    </section>
  );
}
