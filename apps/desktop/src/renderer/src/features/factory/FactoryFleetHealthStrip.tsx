import { useCallback, useEffect, useRef, useState } from "react";
import {
  formatFactoryAgeCompact,
  type FactoryFleetHealth,
  type FactoryFleetWorker,
  type FactoryWorkerState,
} from "@pwragent/shared/factory-guided-setup";
import { ChevronRightIcon, PauseIcon } from "../../icons";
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

/** An outside thread that holds issues Factory could take over by adoption. */
export interface FactoryFleetAdoptableHold {
  thread: FactoryDeliveryLoopExternalThread;
  issueKeys: string[];
}

/**
 * The Fleet headline and its secondary rows. The headline counts only what is
 * moving (`working`) and what is waiting on the operator (`needsYou`); stale
 * workers, outside threads (adoptable, watched, idle or offline), held issues, and the
 * refinery are context that the popover lists but the headline never adds.
 */
export interface FactoryFleetHeadline {
  working: number;
  needsYou: number;
  /** `fleet.needRecovery`: stalled/offline workers, refinery, blocked items, read failures. */
  recovery: number;
  adoptable: FactoryFleetAdoptableHold[];
  stale: number;
  watching: FactoryDeliveryLoopExternalThread[];
  idle: FactoryDeliveryLoopExternalThread[];
  /** Outside threads whose owner is unreachable; never reported as idle. */
  offline: FactoryDeliveryLoopExternalThread[];
  held: number;
}

export function deriveFactoryFleetHeadline(params: {
  fleet: FactoryFleetHealth;
  outsideThreads?: readonly FactoryDeliveryLoopExternalThread[];
  heldCount?: number;
}): FactoryFleetHeadline {
  const counts = countFactoryFleetWorkers(params.fleet);
  const adoptable: FactoryFleetAdoptableHold[] = [];
  const watching: FactoryDeliveryLoopExternalThread[] = [];
  const idle: FactoryDeliveryLoopExternalThread[] = [];
  const offline: FactoryDeliveryLoopExternalThread[] = [];
  const claimedKeys = new Set<string>();
  for (const thread of params.outsideThreads ?? []) {
    const keys = thread.adoptableIssueKeys.filter((key) => !claimedKeys.has(key));
    for (const key of keys) claimedKeys.add(key);
    if (keys.length > 0) {
      adoptable.push({ thread, issueKeys: keys });
    } else if (thread.status === "active") {
      watching.push(thread);
    } else if (thread.status === "offline") {
      offline.push(thread);
    } else {
      idle.push(thread);
    }
  }
  const recovery = Math.max(0, params.fleet.needRecovery);
  return {
    working: counts.working,
    // External threads never count, even when Factory could adopt their issues.
    needsYou: recovery,
    recovery,
    adoptable,
    stale: counts.stale,
    watching,
    idle,
    offline,
    held: Math.max(0, params.heldCount ?? 0),
  };
}

const WORKER_TONE: Record<FactoryWorkerState, FactoryStatusMarkTone> = {
  working: "done",
  stale: "stale",
  stuck: "fail",
};

const POPOVER_LIST_LIMIT = 5;

/** "3 other threads in scope: 2 are idle and 1 is offline. They aren’t counted above." */
export function describeQuietOutsideThreads(idle: number, offline: number): string {
  const verb = (count: number) => (count === 1 ? "is" : "are");
  const total = idle + offline;
  const lead = `${total} other ${total === 1 ? "thread" : "threads"} in scope`;
  const states = idle > 0 && offline > 0
    ? `: ${idle} ${verb(idle)} idle and ${offline} ${verb(offline)} offline`
    : offline > 0
      ? ` ${verb(offline)} offline`
      : ` ${verb(idle)} idle`;
  return `${lead}${states}. They aren’t counted above.`;
}

export interface FactoryFleetHealthStripProps {
  fleet: FactoryFleetHealth;
  defaultOpen?: boolean;
  onShowInStuck?: () => void;
  outsideThreads?: readonly FactoryDeliveryLoopExternalThread[];
  /** Issues whose dispatch is held by an open PR, tracker state, or an adopted thread. */
  heldCount?: number;
  /** Opens the Backlog External filter. */
  onReviewOutside?: () => void;
  onOpenThread?: (threadRef: string) => void;
  /** Starts adoption of an outside thread for the given held issue. */
  onAdoptThread?: (threadRef: string, issueKey: string) => void;
}

/**
 * The Fleet pill in the Factory view bar: `N working · M needs you`. Its
 * accessible name comes from its visible content, so it always states both
 * counts. Everything else moves into the popover as labelled secondary rows.
 */
export function FactoryFleetHealthStrip(props: FactoryFleetHealthStripProps) {
  const {
    fleet,
    defaultOpen = false,
    onShowInStuck,
    outsideThreads,
    heldCount,
    onReviewOutside,
    onOpenThread,
    onAdoptThread,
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

  const headline = deriveFactoryFleetHeadline({ fleet, outsideThreads, heldCount });
  const refineryShown = fleet.refinery.state === "offline" || fleet.refinery.state === "paused";
  const hasAnySignal = fleet.workers.length > 0
    || refineryShown
    || headline.needsYou > 0
    || (outsideThreads?.length ?? 0) > 0
    || headline.held > 0;
  if (!hasAnySignal) return null;

  const closeThen = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  return (
    <span className="factory-fleet-health-wrap" data-testid="factory-fleet-health-wrap">
      <button
        ref={triggerRef}
        type="button"
        className="factory-fleet-health"
        data-testid="factory-fleet-health"
        data-problems={headline.needsYou > 0 ? "true" : undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="factory-fleet-health__seg" data-state="working">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <circle cx="8" cy="8" r="3" />
          </svg>
          <span className="factory-fleet-health__n" data-count="working">{headline.working}</span>{" "}
          <span className="factory-fleet-health__w">working</span>
        </span>{" "}
        <span
          className="factory-fleet-health__seg"
          data-state={headline.needsYou > 0 ? "needs-you" : "needs-you-none"}
        >
          <PauseIcon size={11} aria-hidden="true" />
          <span className="factory-fleet-health__n" data-count="needs-you">{headline.needsYou}</span>{" "}
          <span className="factory-fleet-health__w">needs you</span>
        </span>
      </button>

      {open ? (
        <FactoryFleetPopover
          ref={popoverRef}
          fleet={fleet}
          headline={headline}
          onOpenThread={onOpenThread ? (threadRef) => {
            setOpen(false);
            onOpenThread(threadRef);
          } : undefined}
          onAdoptThread={onAdoptThread ? (threadRef, issueKey) => {
            setOpen(false);
            onAdoptThread(threadRef, issueKey);
          } : undefined}
          onReviewOutside={onReviewOutside ? closeThen(onReviewOutside) : undefined}
          onShowInStuck={onShowInStuck ? closeThen(onShowInStuck) : undefined}
        />
      ) : null}
    </span>
  );
}

function FleetWorkerRow(props: { worker: FactoryFleetWorker; now: number }) {
  const { worker, now } = props;
  return (
    <li data-state={worker.state}>
      <FactoryStatusMark tone={WORKER_TONE[worker.state]} />
      <span className="factory-fleet-health__who">
        <b>{worker.itemTitle}</b>
        <span className="factory-fleet-health__meta">
          <FactoryOwnerChip host={worker.host} now={now} />
          <span>
            {worker.itemRef} · {worker.step}
          </span>
        </span>
      </span>
      <span className="factory-fleet-health__state">
        <span className="factory-fleet-health__stateword">{worker.state}</span>
        <span className="factory-fleet-health__age">
          {formatFactoryAgeCompact(worker.lastProgressAt, now)}
        </span>
      </span>
    </li>
  );
}

function FleetMore(props: { hidden: number }) {
  if (props.hidden <= 0) return null;
  return <li className="factory-fleet-health__more">+{props.hidden} more</li>;
}

export function FactoryFleetPopover(props: {
  fleet: FactoryFleetHealth;
  headline: FactoryFleetHeadline;
  onShowInStuck?: () => void;
  onReviewOutside?: () => void;
  onOpenThread?: (threadRef: string) => void;
  onAdoptThread?: (threadRef: string, issueKey: string) => void;
  ref?: React.Ref<HTMLDivElement>;
}) {
  const { fleet, headline, onShowInStuck, ref, onReviewOutside, onOpenThread, onAdoptThread } = props;
  const byAge = (a: FactoryFleetWorker, b: FactoryFleetWorker) => a.lastProgressAt - b.lastProgressAt;
  const stuck = fleet.workers.filter((w) => w.state === "stuck").sort(byAge);
  const working = fleet.workers.filter((w) => w.state === "working").sort(byAge);
  const stale = fleet.workers.filter((w) => w.state === "stale").sort(byAge);
  const refinery = fleet.refinery;
  const firstAdoptable = headline.adoptable[0];
  const firstAdoptableKey = firstAdoptable?.issueKeys[0];

  const primary = headline.recovery > 0 && onShowInStuck
    ? { label: "Show in Stuck", run: onShowInStuck }
    : firstAdoptable && onReviewOutside
      ? { label: "Review in Backlog", run: onReviewOutside }
      : firstAdoptable && firstAdoptableKey && onAdoptThread
        ? {
          label: "Review hold",
          run: () => onAdoptThread(firstAdoptable.thread.threadRef, firstAdoptableKey),
        }
        : null;

  const secondaryRows = stale.length + headline.adoptable.length + headline.watching.length
    + (headline.held > 0 ? 1 : 0) + (refinery.state !== "none" ? 1 : 0);

  return (
    <div
      ref={ref}
      className="factory-toolbar-popover factory-fleet-health__popover"
      role="dialog"
      aria-labelledby="factory-fleet-popover-title"
      data-testid="factory-fleet-popover"
    >
      <div className="factory-fleet-health__phead">
        <div className="factory-fleet-health__ptitle">
          <b id="factory-fleet-popover-title">Fleet</b>
          <span className="factory-fleet-health__summary">
            {headline.working} working · {headline.needsYou} {headline.needsYou === 1 ? "needs" : "need"} you
          </span>
        </div>
        {primary ? (
          <button
            type="button"
            className="button button--primary factory-btn--sm"
            data-testid="factory-fleet-primary"
            onClick={primary.run}
          >
            {primary.label}
          </button>
        ) : null}
      </div>

      {headline.needsYou > 0 ? (
        <section className="factory-fleet-health__section" aria-labelledby="factory-fleet-needs-you">
          <div className="factory-toolbar-popover__head" id="factory-fleet-needs-you">
            Needs you · {headline.needsYou}
          </div>
          <ul className="factory-fleet-health__list">
            {stuck.slice(0, POPOVER_LIST_LIMIT).map((worker) => (
              <FleetWorkerRow key={worker.id} worker={worker} now={fleet.observedAt} />
            ))}
            <FleetMore hidden={stuck.length - POPOVER_LIST_LIMIT} />
            {headline.recovery > 0 ? (
              <li className="factory-fleet-health__recovery" data-state="recovery">
                <FactoryStatusMark tone="fail" />
                <span className="factory-fleet-health__who">
                  <b>
                    {headline.recovery} {headline.recovery === 1 ? "item needs" : "items need"} recovery
                  </b>
                </span>
                {onShowInStuck && primary?.label !== "Show in Stuck" ? (
                  <button type="button" className="factory-link-btn" onClick={onShowInStuck}>
                    Show in Stuck
                    <ChevronRightIcon size={11} />
                  </button>
                ) : null}
              </li>
            ) : null}
          </ul>
        </section>
      ) : null}

      {working.length > 0 ? (
        <section className="factory-fleet-health__section" aria-labelledby="factory-fleet-working">
          <div className="factory-toolbar-popover__head" id="factory-fleet-working">
            Working · {working.length}
          </div>
          <ul className="factory-fleet-health__list">
            {working.slice(0, POPOVER_LIST_LIMIT).map((worker) => (
              <FleetWorkerRow key={worker.id} worker={worker} now={fleet.observedAt} />
            ))}
            <FleetMore hidden={working.length - POPOVER_LIST_LIMIT} />
          </ul>
        </section>
      ) : null}

      {secondaryRows > 0 ? (
        <section className="factory-fleet-health__section" aria-labelledby="factory-fleet-context">
          <div className="factory-toolbar-popover__head" id="factory-fleet-context">
            Not counted above
          </div>
          <ul className="factory-fleet-health__list factory-fleet-health__list--secondary">
            {stale.slice(0, POPOVER_LIST_LIMIT).map((worker) => (
              <FleetWorkerRow key={worker.id} worker={worker} now={fleet.observedAt} />
            ))}
            <FleetMore hidden={stale.length - POPOVER_LIST_LIMIT} />
            {headline.adoptable.slice(0, POPOVER_LIST_LIMIT).map(({ thread, issueKeys }) => (
              <li key={thread.threadRef} data-state="external" data-testid="factory-fleet-adoptable">
                <FactoryStatusMark tone="paused" />
                <span className="factory-fleet-health__who">
                  <b>{issueKeys.join(", ")} {issueKeys.length === 1 ? "is" : "are"} held outside Factory</b>
                  <span className="factory-fleet-health__note">
                    Thread “{thread.title}” already works on {issueKeys.length === 1 ? "it" : "them"}.
                    Adopt it to let Factory continue there.
                  </span>
                </span>
                {onAdoptThread ? (
                  <button
                    type="button"
                    className="factory-link-btn"
                    onClick={() => onAdoptThread(thread.threadRef, issueKeys[0]!)}
                  >
                    Adopt…
                  </button>
                ) : null}
              </li>
            ))}
            <FleetMore hidden={headline.adoptable.length - POPOVER_LIST_LIMIT} />
            {headline.watching.slice(0, POPOVER_LIST_LIMIT).map((thread) => (
              <li key={thread.threadRef} data-state="watching">
                <FactoryStatusMark tone="todo" />
                <span className="factory-fleet-health__who">
                  <b>{thread.title}</b>
                  <span className="factory-fleet-health__meta">
                    <span>
                      Watching · {thread.hostLabel}
                      {thread.issueKeys.length ? ` · ${thread.issueKeys.join(", ")}` : ""}
                    </span>
                  </span>
                </span>
                {onOpenThread ? (
                  <button type="button" className="factory-link-btn" onClick={() => onOpenThread(thread.threadRef)}>
                    Open thread
                  </button>
                ) : null}
              </li>
            ))}
            <FleetMore hidden={headline.watching.length - POPOVER_LIST_LIMIT} />
            {headline.held > 0 ? (
              <li data-state="held-secondary">
                <FactoryStatusMark tone="paused" />
                <span className="factory-fleet-health__who">
                  <b>{headline.held} {headline.held === 1 ? "issue" : "issues"} held</b>
                  <span className="factory-fleet-health__meta">
                    <span>Waiting on an open PR, tracker state, or an adopted thread</span>
                  </span>
                </span>
              </li>
            ) : null}
            {refinery.state !== "none" ? (
              <li data-state={`refinery-${refinery.state}`}>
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
              </li>
            ) : null}
          </ul>
        </section>
      ) : null}

      {headline.idle.length + headline.offline.length > 0 ? (
        <div className="factory-toolbar-popover__foot factory-fleet-health__foot">
          <span>{describeQuietOutsideThreads(headline.idle.length, headline.offline.length)}</span>
          {onReviewOutside ? (
            <button type="button" className="factory-link-btn" onClick={onReviewOutside}>
              Show
              <ChevronRightIcon size={11} />
            </button>
          ) : null}
        </div>
      ) : headline.needsYou === 0 && working.length === 0 ? (
        <div className="factory-toolbar-popover__foot factory-fleet-health__foot">
          <span>Nothing is running or waiting on you.</span>
        </div>
      ) : null}
    </div>
  );
}
