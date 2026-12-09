import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  aggregateFactoryReadHealth,
  formatFactoryAgeCompact,
  formatFactoryClockTime,
  primaryActionForFailure,
  type FactoryProblem,
  type FactoryProblemKind,
  type FactoryReadHealth,
  type FactoryReadSourceId,
  type FactoryReadSourceStatus,
} from "@pwragent/shared/factory-guided-setup";
import { CheckIcon, ClockIcon, PauseIcon, PlugIcon, RefreshIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { formatRelativeTime } from "../navigation/thread-time";
import { FactoryDiagnostics, FactoryOwnerChip, FactoryStatusMark } from "./FactoryAuthoritySummary";

// ---------------------------------------------------------------------------
// useFactoryReadHealth hook (§5.1–5.3)
// ---------------------------------------------------------------------------

export function useFactoryReadHealth() {
  const [sourcesById, setSourcesById] = useState<Readonly<Record<string, FactoryReadSourceStatus>>>({});

  const recordSuccess = useCallback((params: {
    id: FactoryReadSourceId;
    label: string;
    scopeLabel: string;
    observedAt?: number;
  }) => {
    const at = params.observedAt ?? Date.now();
    setSourcesById((prev) => ({
      ...prev,
      [params.id]: {
        id: params.id,
        label: params.label,
        scopeLabel: params.scopeLabel,
        ok: true,
        lastSuccessAt: at,
        lastAttemptAt: at,
      },
    }));
  }, []);

  const recordFailure = useCallback((params: {
    id: FactoryReadSourceId;
    label: string;
    scopeLabel: string;
    error: string;
    attemptedAt?: number;
  }) => {
    const at = params.attemptedAt ?? Date.now();
    setSourcesById((prev) => {
      const existing = prev[params.id];
      return {
        ...prev,
        [params.id]: {
          id: params.id,
          label: params.label,
          scopeLabel: params.scopeLabel,
          ok: false,
          ...(existing?.lastSuccessAt !== undefined ? { lastSuccessAt: existing.lastSuccessAt } : {}),
          lastAttemptAt: at,
          failingSince: existing && !existing.ok && existing.failingSince !== undefined
            ? existing.failingSince
            : at,
          error: params.error,
        },
      };
    });
  }, []);

  const pruneProjects = useCallback((activeProjectKeys: ReadonlySet<string>) => {
    setSourcesById((prev) => {
      let changed = false;
      const next: Record<string, FactoryReadSourceStatus> = {};
      for (const [id, status] of Object.entries(prev)) {
        if (id.startsWith("inventory:") || id.startsWith("policy:")) {
          const projectKey = id.slice(id.indexOf(":") + 1);
          if (!activeProjectKeys.has(projectKey)) {
            changed = true;
            continue;
          }
        }
        next[id] = status;
      }
      return changed ? next : prev;
    });
  }, []);

  const health = useMemo<FactoryReadHealth>(
    () => ({ sources: Object.values(sourcesById) }),
    [sourcesById],
  );

  return {
    health,
    sourcesById,
    recordSuccess,
    recordFailure,
    pruneProjects,
  };
}

// ---------------------------------------------------------------------------
// ReadHealthStatus + ReadHealthPopover (§5.1)
// ---------------------------------------------------------------------------

export interface FactoryReadHealthStatusProps {
  health: FactoryReadHealth;
  observedAt?: number;
  busy: boolean;
  online: boolean;
  defaultOpen?: boolean;
  onRefreshAll: () => void;
  onRetrySource?: (sourceId: FactoryReadSourceId) => void;
}

export function FactoryReadHealthStatus(props: FactoryReadHealthStatusProps) {
  const {
    health,
    observedAt,
    busy,
    online,
    defaultOpen = false,
    onRefreshAll,
    onRetrySource,
  } = props;
  const [open, setOpen] = useState(defaultOpen);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const closePopover = useCallback(() => setOpen(false), []);
  useDismissableLayer({
    open,
    surfaceRef: popoverRef,
    triggerRef,
    onDismiss: closePopover,
  });
  useDismissOnOutsidePointer(open, popoverRef, closePopover, triggerRef);

  const heldFocusRef = useRef(false);
  const wasOpenRef = useRef(open);
  if (wasOpenRef.current && !open && typeof document !== "undefined") {
    const surface = popoverRef.current;
    const active = document.activeElement;
    heldFocusRef.current = surface !== null && active !== null && surface.contains(active);
  }
  wasOpenRef.current = open;

  useEffect(() => {
    if (!open && heldFocusRef.current) {
      heldFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [open]);

  const aggregate = useMemo(
    () => aggregateFactoryReadHealth(health, busy),
    [busy, health],
  );
  const now = Date.now();
  const effectiveObservedAt = aggregate.latestSuccessAt ?? observedAt;

  const statusText = (() => {
    if (aggregate.state === "refreshing") return "Refreshing…";
    if (aggregate.state === "ok") {
      return effectiveObservedAt !== undefined
        ? `Updated ${formatRelativeTime(effectiveObservedAt)}`
        : "";
    }
    if (aggregate.state === "offline") {
      const clock = aggregate.oldestStaleAt !== undefined
        ? formatFactoryClockTime(aggregate.oldestStaleAt)
        : undefined;
      return clock ? `Offline · showing ${clock}` : "Offline";
    }
    const age = aggregate.oldestStaleAt !== undefined
      ? ` · ${formatFactoryAgeCompact(aggregate.oldestStaleAt, now)} old`
      : "";
    return `${aggregate.failedCount} ${aggregate.failedCount === 1 ? "read" : "reads"} failed${age}`;
  })();

  if (aggregate.state === "ok" || aggregate.state === "refreshing") {
    return (
      <span
        className="factory-read-health"
        data-state={aggregate.state}
        data-testid="factory-refresh-status"
      >
        <span className="factory-read-health__text" aria-hidden="true">
          {statusText}
        </span>
        <span className="factory-sr" aria-live="polite" aria-atomic="true">
          {busy ? "Refreshing…" : ""}
        </span>
        <button
          type="button"
          className="button button--ghost factory-icon-btn factory-refresh-btn tooltip-target"
          data-busy={busy ? "true" : "false"}
          data-tooltip="Refresh pull requests"
          aria-label="Refresh pull requests"
          aria-busy={busy || undefined}
          disabled={busy || !online}
          onClick={onRefreshAll}
        >
          <RefreshIcon size={15} className={busy ? "factory-fgs-spin" : undefined} />
        </button>
      </span>
    );
  }

  return (
    <span
      className="factory-read-health"
      data-state={aggregate.state}
      data-testid="factory-refresh-status"
    >
      <span className="factory-sr" aria-live="polite" aria-atomic="true">
        {statusText}
      </span>
      <button
        ref={triggerRef}
        type="button"
        className="factory-read-health__trigger"
        data-testid="factory-read-health-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`${statusText}. Show read health`}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 2.5l6 10.5H2z" />
          <path d="M8 6.5v3" />
          <path d="M8 11.4v.1" />
        </svg>
        <span className="factory-read-health__text">{statusText}</span>
      </button>
      <button
        type="button"
        className="button button--ghost factory-icon-btn factory-refresh-btn tooltip-target"
        data-busy={busy ? "true" : "false"}
        data-tooltip={`Retry ${aggregate.failedCount} failed ${aggregate.failedCount === 1 ? "read" : "reads"}`}
        aria-label="Refresh pull requests"
        disabled={busy || !online}
        onClick={onRefreshAll}
      >
        <RefreshIcon size={15} />
      </button>

      {open ? (
        <div
          ref={popoverRef}
          className="factory-toolbar-popover factory-read-health__popover"
          role="dialog"
          aria-label="Read health"
          data-testid="factory-read-health-popover"
        >
          <div className="factory-toolbar-popover__head">Reads</div>
          <ul className="factory-read-health__list">
            {health.sources.map((src) => {
              const refTs = src.lastSuccessAt ?? src.lastAttemptAt;
              const ageLabel = src.ok
                ? (now - refTs < 60_000 ? "now" : `${formatFactoryAgeCompact(refTs, now)} ago`)
                : `${formatFactoryAgeCompact(refTs, now)} old`;
              return (
                <li key={src.id} data-state={src.ok ? "ok" : "failed"}>
                  <FactoryStatusMark tone={src.ok ? "done" : "stale"} />
                  <span className="factory-read-health__src">
                    <b>{src.label}</b>
                    <span>{src.scopeLabel}</span>
                  </span>
                  <span className="factory-read-health__age">{ageLabel}</span>
                  {src.ok ? null : (
                    <button
                      type="button"
                      className="button button--secondary factory-btn--sm"
                      onClick={() => {
                        if (onRetrySource) onRetrySource(src.id);
                        else onRefreshAll();
                      }}
                    >
                      Retry
                    </button>
                  )}
                  {!src.ok && src.error ? (
                    <span className="factory-read-health__err">{src.error}</span>
                  ) : null}
                </li>
              );
            })}
          </ul>
          <p className="factory-toolbar-popover__foot">
            Rows from a failed read stay visible and are marked with their age.
          </p>
        </div>
      ) : null}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Inline scoped StaleNotice (§5.2)
// ---------------------------------------------------------------------------

export function FactoryStaleNotice(props: {
  sourceLabel: string;
  lastSuccessAt?: number;
  error?: string;
  retrying?: boolean;
  now?: number;
  onRetry: () => void;
}) {
  const { sourceLabel, lastSuccessAt, error, retrying = false, now, onRetry } = props;
  const effectiveNow = now ?? Date.now();
  const shownClock = lastSuccessAt !== undefined ? formatFactoryClockTime(lastSuccessAt) : undefined;
  const age = lastSuccessAt !== undefined ? formatFactoryAgeCompact(lastSuccessAt, effectiveNow) : undefined;

  return (
    <div
      className="factory-stale-notice"
      role="status"
      data-state={retrying ? "retrying" : "failed"}
      data-testid="factory-stale-notice"
    >
      {retrying ? (
        <RefreshIcon size={13} className="factory-fgs-spin" />
      ) : (
        <ClockIcon size={13} />
      )}
      <span className="factory-stale-notice__text">
        {retrying ? (
          <>Retrying {sourceLabel.toLowerCase()}…</>
        ) : (
          <>
            <b>Couldn&apos;t refresh</b>
            {shownClock && age ? ` · showing ${shownClock} (${age} old)` : ""}
          </>
        )}
      </span>
      <button
        type="button"
        className={error ? "factory-link-btn tooltip-target" : "factory-link-btn"}
        disabled={retrying}
        data-tooltip={error || undefined}
        onClick={onRetry}
      >
        Retry
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Stuck ProblemRow & ProblemDetail (§7.1–7.3)
// ---------------------------------------------------------------------------

const KIND_LABELS: Record<FactoryProblemKind, string> = {
  offline: "Owner offline",
  stalled: "Stalled",
  blocked: "Blocked",
  read: "Read failed",
};

function ProblemKindIcon({ kind }: { kind: FactoryProblemKind }) {
  if (kind === "offline") return <PlugIcon size={12} />;
  if (kind === "stalled") return <PauseIcon size={11} />;
  if (kind === "read") return <ClockIcon size={12} />;
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 2.5l6 10.5H2z" />
      <path d="M8 6.5v3" />
      <path d="M8 11.4v.1" />
    </svg>
  );
}

export function FactoryProblemRow(props: {
  problem: FactoryProblem;
  selected: boolean;
  now?: number;
  onSelect: (problemKey: string) => void;
}) {
  const { problem, selected, now, onSelect } = props;
  const effectiveNow = now ?? Date.now();
  const sinceAge = formatFactoryAgeCompact(problem.since, effectiveNow);

  return (
    <button
      type="button"
      className={selected ? "factory-problem is-selected" : "factory-problem"}
      data-kind={problem.kind}
      data-testid="factory-problem-row"
      aria-current={selected ? "true" : undefined}
      onClick={() => onSelect(problem.key)}
    >
      <span className="factory-problem__kind">
        <ProblemKindIcon kind={problem.kind} />
        {KIND_LABELS[problem.kind]}
      </span>
      <span className="factory-problem__since">{sinceAge}</span>
      <span className="factory-problem__title">{problem.title}</span>
      <span className="factory-problem__next">
        <FactoryOwnerChip host={problem.owner} now={effectiveNow} />
        <span className="factory-problem__action">{problem.action.label} →</span>
      </span>
    </button>
  );
}

export function FactoryProblemDetail(props: {
  problem: FactoryProblem;
  resolved?: boolean;
  now?: number;
  onAction: (actionId: string, problem: FactoryProblem) => void;
  onCopyDiagnostics?: (text: string) => void;
  onOpenFullLog?: (logRef?: string) => void;
}) {
  const { problem, resolved = false, now, onAction, onCopyDiagnostics, onOpenFullLog } = props;
  const effectiveNow = now ?? Date.now();
  const sinceAge = formatFactoryAgeCompact(problem.since, effectiveNow);
  const actionSpec = primaryActionForFailure(problem.code, {
    isRefinery: problem.kind === "offline",
  });

  return (
    <div className="factory-setup-step" data-testid="factory-problem-detail">
      <header className="factory-setup-step__head">
        {resolved ? (
          <span className="factory-eyebrow factory-eyebrow--done">
            <CheckIcon size={12} />
            Resolved
          </span>
        ) : (
          <span className="factory-eyebrow factory-eyebrow--warn">
            <ProblemKindIcon kind={problem.kind} />
            {KIND_LABELS[problem.kind]} · {sinceAge}
          </span>
        )}
        <h2>{problem.title}</h2>
      </header>

      <dl className="factory-kv">
        <dt>Owner</dt>
        <dd>
          <FactoryOwnerChip host={problem.owner} now={effectiveNow} />
        </dd>
        <dt>Reason</dt>
        <dd>{problem.reason}</dd>
      </dl>

      {!resolved ? (
        <div className="factory-setup-step__actions">
          <button
            type="button"
            className="button button--primary factory-btn--icon"
            onClick={() => onAction(problem.action.id, problem)}
          >
            {problem.code === "owner_offline" ? (
              <PlugIcon size={13} />
            ) : problem.code === "read_failed" ? (
              <RefreshIcon size={13} />
            ) : null}
            {problem.action.label}
          </button>
          {problem.secondary ? (
            <button
              type="button"
              className="button button--ghost"
              onClick={() => onAction(problem.secondary!.id, problem)}
            >
              {problem.secondary.label}
            </button>
          ) : null}
        </div>
      ) : null}

      {problem.events.length > 0 ? (
        <section className="factory-problem-history" aria-label="Recent events">
          <h3>Recent</h3>
          <ol>
            {problem.events.slice(0, 3).map((ev, idx) => (
              <li key={`${ev.at}:${idx}`}>
                <span className="factory-mono">{formatFactoryClockTime(ev.at)}</span>
                <span>{ev.text}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {problem.diagnostics ? (
        <FactoryDiagnostics
          diagnostics={problem.diagnostics}
          reason={problem.reason}
          defaultOpen={actionSpec.diagnosticsOpenByDefault}
          onCopy={onCopyDiagnostics}
          onOpenFullLog={onOpenFullLog}
        />
      ) : null}
    </div>
  );
}
