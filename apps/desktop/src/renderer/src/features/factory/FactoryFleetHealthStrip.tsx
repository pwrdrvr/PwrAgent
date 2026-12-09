import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatFactoryAgeCompact,
  type FactoryFleetHealth,
  type FactoryWorkerState,
} from "@pwragent/shared/factory-guided-setup";
import { ChevronRightIcon, ClockIcon, PauseIcon, PlugIcon } from "../../icons";
import type { FactoryDeliveryLoopExternalThread } from "@pwragent/shared/factory-delivery-loop";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { FactoryOwnerChip, FactoryStatusMark, type FactoryStatusMarkTone } from "./FactoryAuthoritySummary";

export function countFactoryFleetWorkers(fleet: FactoryFleetHealth): Record<FactoryWorkerState, number> {
  const counts: Record<FactoryWorkerState, number> = { working: 0, stale: 0, stuck: 0 };
  for (const worker of fleet.workers) {
    counts[worker.state] += 1;
  }
  return counts;
}

const WORKER_TONE: Record<FactoryWorkerState, FactoryStatusMarkTone> = {
  working: "done",
  stale: "stale",
  stuck: "fail",
};

export interface FactoryFleetHealthStripProps {
  fleet: FactoryFleetHealth;
  compact?: boolean;
  phone?: boolean;
  defaultOpen?: boolean;
  onShowInStuck?: () => void;
  outsideThreads?: readonly FactoryDeliveryLoopExternalThread[];
  onReviewOutside?: () => void;
  onOpenThread?: (threadRef: string) => void;
}

/**
 * Toolbar fleet health strip (`3 working · 1 stale · 1 stuck · Refinery offline`)
 * using the exact same `FactoryFleetHealth` derived alongside the Stuck list.
 * Zero-CLS: fixed 26px height, right-anchored leftward growth only.
 */
export function FactoryFleetHealthStrip(props: FactoryFleetHealthStripProps) {
  const { fleet, compact = false, phone = false, defaultOpen = false, onShowInStuck, outsideThreads, onReviewOutside, onOpenThread } = props;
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

  const counts = countFactoryFleetWorkers(fleet);
  const refineryBad = fleet.refinery.state === "offline" || fleet.refinery.state === "paused";
  const outsideCount = outsideThreads?.length ?? 0;
  const hasAnySignal = fleet.workers.length > 0 || refineryBad || outsideCount > 0;
  if (!hasAnySignal) return null;

  const problemSignals = counts.stale + counts.stuck + (refineryBad ? 1 : 0);

  const labelParts = [
    counts.working > 0 || problemSignals === 0 ? `${counts.working} working` : null,
    counts.stale > 0 ? `${counts.stale} stale` : null,
    counts.stuck > 0 ? `${counts.stuck} stuck` : null,
    refineryBad ? `Refinery ${fleet.refinery.state}` : null,
  ].filter(Boolean);

  const visibleSegments: FactoryWorkerState[] = (["working", "stale", "stuck"] as const).filter(
    (state) => counts[state] > 0 && !(compact && state === "working" && problemSignals > 0),
  );

  // Build visible-text-first accessible label so WCAG 2.5.3 label-content-name-mismatch passes.
  const visiblePrefix = phone
    ? String(problemSignals || counts.working || outsideCount)
    : [
      ...visibleSegments.map((s) => `${counts[s]} ${s}`),
      outsideCount ? `${outsideCount} outside Factory` : null,
      refineryBad ? `Refinery ${compact ? (fleet.refinery.state === "offline" ? "off" : "paused") : fleet.refinery.state}` : null,
    ].filter(Boolean).join(" ");

  const ariaLabel = `${visiblePrefix}. Workers: ${labelParts.join(", ")}. Show fleet health`;

  return (
    <span className="factory-fleet-health-wrap" data-testid="factory-fleet-health-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="factory-fleet-health"
        data-testid="factory-fleet-health"
        data-problems={problemSignals > 0 ? "true" : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={ariaLabel}
        onClick={() => setOpen((v) => !v)}
      >
        {phone ? (
          <span
            className="factory-fleet-health__seg"
            data-state={problemSignals > 0 ? "stuck" : "working"}
          >
            {problemSignals > 0 ? (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 2.5l6 10.5H2z" />
                <path d="M8 6.5v3" />
                <path d="M8 11.4v.1" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="8" cy="8" r="3" />
              </svg>
            )}
            <span className="factory-fleet-health__n">{problemSignals || counts.working || outsideCount}</span>
          </span>
        ) : (
          <>
            {visibleSegments.map((state, idx) => (
              <span key={state} className="factory-fleet-health__seg" data-state={state}>
                {idx > 0 ? " " : null}
                {state === "working" ? (
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <circle cx="8" cy="8" r="3" />
                  </svg>
                ) : state === "stale" ? (
                  <ClockIcon size={12} aria-hidden="true" />
                ) : (
                  <PauseIcon size={11} aria-hidden="true" />
                )}
                <span className="factory-fleet-health__n">{counts[state]}</span>{" "}
                <span className="factory-fleet-health__w">{state}</span>
              </span>
            ))}
            {outsideCount > 0 ? (
              <span className="factory-fleet-health__seg">
                {visibleSegments.length > 0 ? " " : null}
                <span className="factory-fleet-health__n">{outsideCount}</span>{" "}
                <span className="factory-fleet-health__w">outside Factory</span>
              </span>
            ) : null}
            {refineryBad ? (
              <span
                className="factory-fleet-health__seg"
                data-state={fleet.refinery.state === "paused" ? "refinery-paused" : "refinery"}
              >
                {visibleSegments.length > 0 || outsideCount ? " " : null}
                <PlugIcon size={12} aria-hidden="true" />
                <span className="factory-fleet-health__w">
                  Refinery{" "}
                  {compact && fleet.refinery.state === "offline"
                    ? "off"
                    : fleet.refinery.state}
                </span>
              </span>
            ) : null}
          </>
        )}
      </button>

      {open ? (
        <FactoryFleetPopover
          ref={popoverRef}
          fleet={fleet}
          outsideThreads={outsideThreads}
          onOpenThread={onOpenThread}
          onReviewOutside={onReviewOutside ? () => {
            setOpen(false);
            onReviewOutside();
          } : undefined}
          onShowInStuck={() => {
            setOpen(false);
            onShowInStuck?.();
          }}
        />
      ) : null}
    </span>
  );
}

export function FactoryFleetPopover(props: {
  fleet: FactoryFleetHealth;
  onShowInStuck?: () => void;
  outsideThreads?: readonly FactoryDeliveryLoopExternalThread[];
  onReviewOutside?: () => void;
  onOpenThread?: (threadRef: string) => void;
  ref?: React.Ref<HTMLDivElement>;
}) {
  const { fleet, onShowInStuck, ref, outsideThreads, onReviewOutside, onOpenThread } = props;
  const order: Record<FactoryWorkerState, number> = { stuck: 0, stale: 1, working: 2 };
  const workers = [...fleet.workers].sort(
    (a, b) => order[a.state] - order[b.state] || a.lastProgressAt - b.lastProgressAt,
  );
  const refinery = fleet.refinery;

  return (
    <div
      ref={ref}
      className="factory-toolbar-popover factory-fleet-health__popover"
      role="dialog"
      aria-label="Fleet health"
      data-testid="factory-fleet-popover"
    >
      <div className="factory-toolbar-popover__head">Workers · {workers.length}</div>
      {workers.length > 0 ? (
        <ul className="factory-fleet-health__list">
          {workers.map((worker) => (
            <li key={worker.id} data-state={worker.state}>
              <FactoryStatusMark tone={WORKER_TONE[worker.state]} />
              <span className="factory-fleet-health__who">
                <b>{worker.itemTitle}</b>
                <span className="factory-fleet-health__meta">
                  <FactoryOwnerChip host={worker.host} now={fleet.observedAt} />
                  <span>
                    {worker.itemRef} · {worker.step}
                  </span>
                </span>
              </span>
              <span className="factory-fleet-health__state">
                <span className="factory-fleet-health__stateword">{worker.state}</span>
                <span className="factory-fleet-health__age">
                  {formatFactoryAgeCompact(worker.lastProgressAt, fleet.observedAt)}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      {outsideThreads?.length ? (
        <>
          <div className="factory-toolbar-popover__head">Managed outside Factory · {outsideThreads.length}</div>
          <ul className="factory-fleet-health__list">
            {outsideThreads.map((thread) => (
              <li key={thread.threadRef}>
                <FactoryStatusMark tone={thread.status === "active" ? "done" : "todo"} />
                <span className="factory-fleet-health__who">
                  <b>{thread.title}</b>
                  <span className="factory-fleet-health__meta">
                    {thread.hostLabel} · {thread.status}{thread.issueKeys.length ? ` · ${thread.issueKeys.join(", ")}` : ""}
                  </span>
                </span>
                {onOpenThread ? (
                  <button type="button" className="factory-link-btn" onClick={() => onOpenThread(thread.threadRef)}>
                    Open thread
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          {onReviewOutside ? (
            <button type="button" className="factory-link-btn" onClick={onReviewOutside}>View in Backlog</button>
          ) : null}
        </>
      ) : null}

      {refinery.state !== "none" ? (
        <div className="factory-fleet-health__refinery" data-state={refinery.state}>
          <FactoryStatusMark
            tone={refinery.state === "active" ? "done" : refinery.state === "paused" ? "paused" : "fail"}
          />
          <span className="factory-fleet-health__who">
            <b>Refinery · {refinery.state}</b>
            <span className="factory-fleet-health__meta">
              {refinery.host ? <FactoryOwnerChip host={refinery.host} now={fleet.observedAt} /> : null}
              {refinery.note ? <span>{refinery.note}</span> : null}
            </span>
          </span>
        </div>
      ) : null}

      <div className="factory-toolbar-popover__foot factory-fleet-health__foot">
        <span>
          {fleet.needRecovery > 0 ? (
            <>
              <b>{fleet.needRecovery}</b>{" "}
              {fleet.needRecovery === 1 ? "item needs recovery" : "items need recovery"}
            </>
          ) : (
            "Nothing needs recovery"
          )}
        </span>
        {fleet.needRecovery > 0 && onShowInStuck ? (
          <button
            type="button"
            className="factory-link-btn"
            onClick={onShowInStuck}
          >
            Show in Stuck
            <ChevronRightIcon size={11} />
          </button>
        ) : null}
      </div>
    </div>
  );
}
