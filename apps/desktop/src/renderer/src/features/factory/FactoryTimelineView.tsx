import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  BanIcon,
  BranchIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  HourglassIcon,
  MergeIcon,
  MergeQueueIcon,
  PackageIcon,
  PullRequestIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "../../icons";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import type { FactoryRow } from "./factory-board";
import { factoryPrSummary } from "./factory-pr-summary";
import { FactoryPrChip, isFactoryCardControlClick, isFactoryRowRemotePeer } from "./FactoryPrChip";
import {
  classifyTimelineGroup,
  createCiDurationTracker,
  FACTORY_DWELL_BUCKETS,
  FACTORY_TIMELINE_SPAN_HOURS,
  FACTORY_TIMELINE_WIDE_PPH,
  FACTORY_TIMELINE_ZOOMS,
  formatDwellDurationMs,
  projectFactoryTimeline,
  recordObservedCiDurations,
  recordObservedDwellTransitions,
  type FactoryDwellTransition,
  type FactoryTimelineActiveAgent,
  type FactoryTimelineCallout,
  type FactoryTimelineCiTracker,
  type FactoryTimelineEventMark,
  type FactoryTimelineGroupKey,
  type FactoryTimelineProjection,
  type FactoryTimelineRow,
} from "./factory-dwell";
import { FactoryObservationTime } from "./FactoryObservationTime";
import { FactoryChip, FactoryHostBadge, FactoryScanner } from "./FactoryPrimitives";
import {
  formatFactoryPrePrThreadCount,
  resolveFactoryPrePrHostLabels,
} from "./factory-prepr-state";

type AgentFilter = "active" | "pr";

interface TimelineSnapshot {
  rows: readonly FactoryRow[];
  anchorNowMs: number;
}

export interface FactoryTimelineViewProps {
  rows: readonly FactoryRow[];
  observedAt?: number;
  pending?: boolean;
  selectedKey?: string;
  localMachineLabel?: string;
  ciDurationsByJob?: ReadonlyMap<string, readonly number[]> | Readonly<Record<string, readonly number[]>>;
  onSelect: (row: FactoryRow) => void;
  onOpenThread: (threadRef: string) => void;
}

function groupAssignmentChanged(
  previous: readonly FactoryRow[],
  next: readonly FactoryRow[],
): boolean {
  if (previous.length !== next.length) return true;
  const prevGroup = new Map<string, FactoryTimelineGroupKey>();
  for (const row of previous) {
    prevGroup.set(row.key, classifyTimelineGroup(row));
  }
  for (const row of next) {
    if (prevGroup.get(row.key) !== classifyTimelineGroup(row)) return true;
  }
  return false;
}

export function FactoryTimelineView(props: FactoryTimelineViewProps) {
  const {
    rows,
    observedAt,
    pending,
    selectedKey,
    localMachineLabel,
    ciDurationsByJob,
    onSelect,
    onOpenThread,
  } = props;

  const mountNowRef = useRef<number>(Date.now());
  const incomingAnchorMs = observedAt ?? mountNowRef.current;

  const dwellHistoryRef = useRef<Map<string, FactoryDwellTransition[]>>(new Map());
  const ciTrackerRef = useRef<FactoryTimelineCiTracker>(createCiDurationTracker());

  const [snapshot, setSnapshot] = useState<TimelineSnapshot>(() => {
    recordObservedDwellTransitions(dwellHistoryRef.current, rows, incomingAnchorMs);
    recordObservedCiDurations(ciTrackerRef.current, rows, incomingAnchorMs);
    return { rows, anchorNowMs: incomingAnchorMs };
  });
  const snapshotRef = useRef<TimelineSnapshot>(snapshot);
  snapshotRef.current = snapshot;

  const pointerHoveredKeyRef = useRef<string | null>(null);
  const pendingSnapshotRef = useRef<TimelineSnapshot | null>(null);
  const [pointerHoveredKey, setPointerHoveredKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const keyboardInputRef = useRef(false);

  // Whether the last input was a key rather than a pointer press, the test
  // Chromium applies to `:focus-visible` on buttons. Focus that a click leaves
  // on a row, or that returns to the row after one (closing the Decision
  // Drawer), never holds the board. Capture, so a handler that stops
  // propagation cannot hide the input.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!MODIFIER_KEYS.has(event.key)) keyboardInputRef.current = true;
    };
    const onPointerDown = () => {
      keyboardInputRef.current = false;
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  // Keyboard focus on a row, or in a menu a row opened (a PR chip's), read
  // live so a row that remounted with focus never leaves a stale hold.
  const keyboardFocusRestsOnRow = useCallback(() => {
    const grid = scrollRef.current;
    const active = grid?.ownerDocument.activeElement ?? null;
    return keyboardInputRef.current && (isTimelineRowTarget(grid, active) || isMenuTarget(active));
  }, []);

  // Stale-while-revalidate: record observed transitions in memory immediately,
  // and defer cross-group reorders while the pointer or keyboard focus rests
  // on the rows.
  useEffect(() => {
    if (snapshotRef.current.rows === rows && snapshotRef.current.anchorNowMs === incomingAnchorMs) {
      return;
    }
    recordObservedDwellTransitions(dwellHistoryRef.current, rows, incomingAnchorMs);
    recordObservedCiDurations(ciTrackerRef.current, rows, incomingAnchorMs);
    const nextSnapshot: TimelineSnapshot = { rows, anchorNowMs: incomingAnchorMs };
    if (
      (pointerHoveredKeyRef.current !== null || keyboardFocusRestsOnRow())
      && groupAssignmentChanged(snapshotRef.current.rows, rows)
    ) {
      pendingSnapshotRef.current = nextSnapshot;
      return;
    }
    pendingSnapshotRef.current = null;
    snapshotRef.current = nextSnapshot;
    setSnapshot(nextSnapshot);
  }, [incomingAnchorMs, keyboardFocusRestsOnRow, rows]);

  const projection = useMemo(
    () => projectFactoryTimeline({
      rows: snapshot.rows,
      anchorNowMs: snapshot.anchorNowMs,
      spanHours: FACTORY_TIMELINE_SPAN_HOURS,
      observedTransitionsByKey: dwellHistoryRef.current,
      ciDurationsByJob,
      ciTracker: ciTrackerRef.current,
      localMachineLabel,
    }),
    [ciDurationsByJob, localMachineLabel, snapshot],
  );

  const [collapsed, setCollapsed] = useState<Partial<Record<FactoryTimelineGroupKey, boolean>>>(() => ({
    draft: true,
  }));

  const canvasRef = useRef<HTMLDivElement>(null);
  const leftRailRef = useRef<HTMLDivElement>(null);
  const zoomIndexRef = useRef<number>(1);
  const pphRef = useRef<number>(FACTORY_TIMELINE_ZOOMS[1]);

  // No-re-render zoom: mutates only `--pph`, `data-zoom`, and `scrollLeft`.
  const applyZoom = useCallback((nextIndex: number, anchorNow = false) => {
    const clamped = Math.max(0, Math.min(FACTORY_TIMELINE_ZOOMS.length - 1, nextIndex));
    zoomIndexRef.current = clamped;
    const canvas = canvasRef.current;
    const scroller = scrollRef.current;
    if (!canvas || !scroller) return;
    const oldPph = pphRef.current;
    const nextPph = FACTORY_TIMELINE_ZOOMS[clamped]!;
    pphRef.current = nextPph;
    const railWidth = leftRailRef.current?.offsetWidth ?? 320;
    const visibleWidth = Math.max(0, scroller.clientWidth - railWidth);
    const centreX = scroller.scrollLeft + visibleWidth / 2;
    const hourAtCentre = oldPph > 0 ? centreX / oldPph : FACTORY_TIMELINE_SPAN_HOURS;
    canvas.style.setProperty("--pph", `${nextPph}px`);
    canvas.dataset.zoom = nextPph >= FACTORY_TIMELINE_WIDE_PPH ? "wide" : "narrow";
    const targetScroll = anchorNow
      ? FACTORY_TIMELINE_SPAN_HOURS * nextPph - visibleWidth + 160
      : hourAtCentre * nextPph - visibleWidth / 2;
    scroller.scrollLeft = Math.max(0, targetScroll);
  }, []);

  useEffect(() => {
    applyZoom(1, true);
  }, [applyZoom]);

  const tooltip = useViewportTooltip({
    className: "factory-timeline__hovercard",
    placement: "beside",
  });
  const { show: showTooltip, hide: hideTooltip } = tooltip;

  const rowsByKeyRef = useRef(projection.rowsByKey);
  rowsByKeyRef.current = projection.rowsByKey;

  // One card serves the pointer and keyboard focus. The most recent of the
  // two shows its row's card; a PR chip either one rests on shows the PR card
  // instead. When one ends, the card falls back to the other: the row the
  // pointer rests on, or the row keyboard focus rests on. Focus a click left
  // behind is not a fallback, so a row's card does not linger after a click.
  const pointerCardRef = useRef<{ item: FactoryTimelineRow; target: HTMLElement; onChip: boolean } | null>(null);

  const showPointerCard = useCallback(() => {
    const pointer = pointerCardRef.current;
    if (pointer && !pointer.onChip) {
      // The latest row data: a refresh that kept the row in place may have changed it.
      const item = rowsByKeyRef.current.get(pointer.item.row.key) ?? pointer.item;
      showTooltip(pointer.target, <TimelineHoverCard item={item} />);
    } else {
      hideTooltip();
    }
  }, [hideTooltip, showTooltip]);

  const showKeyboardFocusCard = useCallback(() => {
    const grid = scrollRef.current;
    const active = grid?.ownerDocument.activeElement;
    const row = keyboardInputRef.current && active instanceof HTMLElement && grid?.contains(active)
      && active.matches(".factory-timeline__row-open")
      ? active.closest<HTMLElement>(".factory-timeline__row")
      : null;
    const item = row && active instanceof HTMLElement ? rowsByKeyRef.current.get(active.dataset.rowKey ?? "") : undefined;
    if (row && item) showTooltip(row, <TimelineHoverCard item={item} />);
    else hideTooltip();
  }, [hideTooltip, showTooltip]);

  const handleRowPointerEnter = useCallback((item: FactoryTimelineRow, target: HTMLElement) => {
    pointerHoveredKeyRef.current = item.row.key;
    setPointerHoveredKey(item.row.key);
    pointerCardRef.current = { item, target, onChip: false };
    showTooltip(target, <TimelineHoverCard item={item} />);
  }, [showTooltip]);

  const applyHeldSnapshot = useCallback(() => {
    const queued = pendingSnapshotRef.current;
    if (!queued) return;
    pendingSnapshotRef.current = null;
    snapshotRef.current = queued;
    setSnapshot(queued);
  }, []);

  // A held refresh applies only once the pointer leaves the rows altogether:
  // on a move straight from one row or lane to another, React fires this
  // leave and then the next row's enter in the same event, so applying here
  // would regroup or remount the row the pointer is arriving on.
  const handleRowPointerLeave = useCallback((rowKey: string, nextTarget: EventTarget | null) => {
    if (pointerHoveredKeyRef.current === rowKey) {
      pointerHoveredKeyRef.current = null;
      setPointerHoveredKey(null);
      pointerCardRef.current = null;
      showKeyboardFocusCard();
      if (!isTimelineRowTarget(scrollRef.current, nextTarget) && !keyboardFocusRestsOnRow()) {
        applyHeldSnapshot();
      }
    }
  }, [applyHeldSnapshot, keyboardFocusRestsOnRow, showKeyboardFocusCard]);

  // Resting on a row's PR chip shows the PR card in place of the row's card.
  const handleChipHover = useCallback((item: FactoryTimelineRow, hovered: boolean) => {
    const pointer = pointerCardRef.current;
    if (pointer?.item.row.key !== item.row.key) return;
    pointer.onChip = hovered;
    showPointerCard();
  }, [showPointerCard]);

  const handleRowFocus = useCallback((item: FactoryTimelineRow, target: HTMLElement) => {
    setFocusedKey(item.row.key);
    showTooltip(target, <TimelineHoverCard item={item} />);
  }, [showTooltip]);

  // Keyboard focus on a row's PR chip shows the PR card in place of the row's card.
  const handleChipFocus = useCallback(() => {
    hideTooltip();
  }, [hideTooltip]);

  const handleRowBlur = useCallback((rowKey: string) => {
    setFocusedKey((prev) => (prev === rowKey ? null : prev));
  }, []);

  // Focus leaving anything in a row (its select button or PR chip), or a menu
  // a row opened. The card falls back to the pointer's row; focus arriving
  // elsewhere in the rows replaces it next. A move to another row (arrow
  // keys, Tab) or into a PR chip's menu keeps a held refresh held, like the
  // pointer, and so does the window losing focus: that blur has no next
  // target and leaves focus on the element it left, where a real move clears
  // it first. Focus leaving the rows applies it unless the pointer still
  // rests on one.
  const handleRowFocusOut = useCallback((nextTarget: EventTarget | null, leaving: EventTarget) => {
    showPointerCard();
    const grid = scrollRef.current;
    const windowBlur = nextTarget === null && grid?.ownerDocument.activeElement === leaving;
    if (
      pointerHoveredKeyRef.current === null
      && !isTimelineRowTarget(grid, nextTarget)
      && !isMenuTarget(nextTarget)
      && !windowBlur
    ) {
      applyHeldSnapshot();
    }
  }, [applyHeldSnapshot, showPointerCard]);

  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const onOpenThreadRef = useRef(onOpenThread);
  onOpenThreadRef.current = onOpenThread;
  const stableSelectRow = useCallback((row: FactoryRow) => {
    onSelectRef.current(row);
  }, []);

  const handleAgentActivate = useCallback((agent: FactoryTimelineActiveAgent) => {
    if (agent.rowKey) {
      const matched = rowsByKeyRef.current.get(agent.rowKey);
      if (matched && (matched.row.pr || matched.row.localItem)) {
        onSelectRef.current(matched.row);
        return;
      }
    }
    onOpenThreadRef.current(agent.threadRef);
  }, []);

  const handleZoomOut = useCallback(() => {
    applyZoom(zoomIndexRef.current - 1);
  }, [applyZoom]);

  const handleZoomIn = useCallback(() => {
    applyZoom(zoomIndexRef.current + 1);
  }, [applyZoom]);

  const handleJumpNow = useCallback(() => {
    applyZoom(zoomIndexRef.current, true);
  }, [applyZoom]);

  const toggleGroup = useCallback((key: FactoryTimelineGroupKey) => {
    setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const initialCanvasStyle = useMemo(
    () => ({
      "--span": projection.spanHours,
      "--pph": `${pphRef.current}px`,
    } as CSSProperties),
    [projection.spanHours],
  );

  return (
    <div className="factory-timeline" data-testid="factory-timeline-view">
      <ActiveAgentsStrip
        agents={projection.agents}
        peerCount={projection.peerAgentCount}
        onActivate={handleAgentActivate}
      />
      <DwellSummaryBand projection={projection} />

      <div
        className="factory-timeline__grid"
        ref={scrollRef}
        tabIndex={0}
        role="region"
        aria-label="Timeline canvas"
        data-testid="factory-timeline-scroll"
      >
        <div className="factory-timeline__left" ref={leftRailRef}>
          <div className="factory-timeline__axis-left" data-testid="factory-timeline-axis-left">
            <span className="factory-timeline__axis-left-label">
              {(() => {
                const timelineLocalItems = projection.groups
                  .filter((group) => group.key === "local")
                  .flatMap((group) => group.rows.map((item) => item.row.localItem))
                  .filter((local): local is NonNullable<typeof local> => Boolean(local));
                const axisPrePrLabels = resolveFactoryPrePrHostLabels(timelineLocalItems);
                if (projection.prCount > 0 && projection.localCount > 0) {
                  return `${projection.prCount} ${projection.prCount === 1 ? "PR" : "PRs"} · ${projection.localCount} ${axisPrePrLabels.boardCountSuffix}`;
                }
                if (projection.localCount > 0) {
                  return formatFactoryPrePrThreadCount(projection.localCount, axisPrePrLabels);
                }
                if (projection.prCount > 0) {
                  return `${projection.prCount} ${projection.prCount === 1 ? "PR" : "PRs"}`;
                }
                return "Timeline";
              })()}
            </span>
          </div>

          {projection.groups.map((group) => {
            const isExpanded = !collapsed[group.key];
            const groupLabel = group.key === "local"
              ? resolveFactoryPrePrHostLabels(
                group.rows
                  .map((item) => item.row.localItem)
                  .filter((local): local is NonNullable<typeof local> => Boolean(local)),
              ).columnLabel
              : group.label;
            return (
              <Fragment key={group.key}>
                <button
                  type="button"
                  className="factory-timeline__group-header"
                  aria-expanded={isExpanded}
                  data-group-key={group.key}
                  onClick={() => toggleGroup(group.key)}
                >
                  <ChevronRightIcon size={12} className="factory-timeline__group-chevron" />
                  <span>{groupLabel}</span>{" "}
                  <span className="factory-timeline__group-count">{group.rows.length}</span>
                  {group.aside ? (
                    <>{" "}<span className="factory-timeline__group-aside">{group.aside}</span></>
                  ) : null}
                </button>
                {isExpanded ? group.rows.map((item) => {
                  const isActive = pointerHoveredKey === item.row.key || focusedKey === item.row.key;
                  return (
                    <TimelineRowLeft
                      key={item.row.key}
                      item={item}
                      selected={selectedKey === item.row.key}
                      hovered={isActive}
                      tooltipId={isActive && tooltip.visible ? tooltip.tooltipId : undefined}
                      onSelect={stableSelectRow}
                      onPointerEnter={handleRowPointerEnter}
                      onPointerLeave={handleRowPointerLeave}
                      onFocusRow={handleRowFocus}
                      onBlurRow={handleRowBlur}
                      onFocusOut={handleRowFocusOut}
                      onChipHover={handleChipHover}
                      onChipFocus={handleChipFocus}
                    />
                  );
                }) : null}
              </Fragment>
            );
          })}
        </div>

        <div className="factory-timeline__right">
          <div
            className="factory-timeline__canvas"
            ref={canvasRef}
            style={initialCanvasStyle}
            data-zoom={pphRef.current >= FACTORY_TIMELINE_WIDE_PPH ? "wide" : "narrow"}
            data-testid="factory-timeline-canvas"
          >
            <div className="factory-timeline__axis" aria-hidden="true">
              {projection.ticks.map((tick) => {
                const distFromNow = Math.abs(tick.hourOffset - projection.spanHours);
                return (
                  <span
                    key={tick.hourOffset}
                    className="factory-timeline__tick"
                    data-minor={tick.minor ? "true" : "false"}
                    data-day={tick.day ? "true" : "false"}
                    data-near-now={distFromNow < 1.25 ? "true" : undefined}
                    data-very-near-now={distFromNow < 0.7 ? "true" : undefined}
                    style={{ "--h": tick.hourOffset } as CSSProperties}
                  >
                    <span>{tick.label}</span>
                  </span>
                );
              })}
              <span className="factory-timeline__now-pill">{projection.nowLabel}</span>
            </div>

            {projection.ticks
              .filter((tick) => !tick.minor)
              .map((tick) => (
                <span
                  key={`g:${tick.hourOffset}`}
                  className="factory-timeline__gridline"
                  aria-hidden="true"
                  style={{ "--h": tick.hourOffset } as CSSProperties}
                />
              ))}
            <span className="factory-timeline__future" aria-hidden="true" />
            <span className="factory-timeline__nowline" aria-hidden="true" />

            {projection.groups.map((group) => {
              const isExpanded = !collapsed[group.key];
              return (
                <Fragment key={group.key}>
                  <div className="factory-timeline__group-band" aria-hidden="true" />
                  {isExpanded ? group.rows.map((item) => (
                    <TimelineLaneRight
                      key={item.row.key}
                      item={item}
                      selected={selectedKey === item.row.key}
                      hovered={pointerHoveredKey === item.row.key || focusedKey === item.row.key}
                      onSelect={stableSelectRow}
                      onEnter={handleRowPointerEnter}
                      onLeave={handleRowPointerLeave}
                    />
                  )) : null}
                </Fragment>
              );
            })}
          </div>
        </div>
      </div>

      <TimelineFooterBar
        observedAt={observedAt}
        pending={pending}
        onZoomOut={handleZoomOut}
        onZoomIn={handleZoomIn}
        onJumpNow={handleJumpNow}
      />

      {tooltip.tooltipNode}
    </div>
  );
}

const ActiveAgentsStrip = memo(function ActiveAgentsStrip(props: {
  agents: readonly FactoryTimelineActiveAgent[];
  peerCount: number;
  onActivate: (agent: FactoryTimelineActiveAgent) => void;
}) {
  const { agents, peerCount, onActivate } = props;
  const [filter, setFilter] = useState<AgentFilter>("active");
  const prAgents = useMemo(() => agents.filter((agent) => agent.prNumber !== undefined), [agents]);
  const visibleAgents = filter === "pr" ? prAgents : agents;

  return (
    <section className="factory-timeline__agents" aria-label="Active agents">
      <div className="factory-timeline__agents-head">
        <h2>Agents</h2>
        <div className="factory-view-switch" role="group" aria-label="Agent filter">
          <button
            type="button"
            className="factory-view-switch__button"
            aria-pressed={filter === "active"}
            onClick={() => setFilter("active")}
          >
            Active <span className="factory-filter-count">{agents.length}</span>
          </button>
          <button
            type="button"
            className="factory-view-switch__button"
            aria-pressed={filter === "pr"}
            onClick={() => setFilter("pr")}
          >
            On a PR <span className="factory-filter-count">{prAgents.length}</span>
          </button>
        </div>
        <span className="factory-harness" title="Running on Federation peers">
          {peerCount} on peers
        </span>
      </div>

      {visibleAgents.length > 0 ? (
        <ul className="factory-timeline__agents-list">
          {visibleAgents.map((agent) => {
            const hostName = agent.instanceLabel ?? (agent.remote ? "Peer" : "this machine");
            const scannerLabel = agent.remote ? `Running on ${hostName}` : "Running on this machine";
            const tooltipTitle = agent.harnessLabel
              ? `${agent.role} on ${hostName} · ${agent.harnessLabel}`
              : `${agent.role} on ${hostName}`;
            return (
              <li key={agent.key} className="factory-timeline__agent-item">
                {/* The open button covers the title band; the PR chip is a sibling control. */}
                <div
                  className="factory-timeline__agent-card"
                  title={tooltipTitle}
                  onClick={(event) => {
                    if (!isFactoryCardControlClick(event)) onActivate(agent);
                  }}
                >
                  <FactoryScanner remote={agent.remote} label={scannerLabel} />
                  <button type="button" className="factory-timeline__agent-open" onClick={() => onActivate(agent)}>
                    <span className="factory-timeline__agent-title">{agent.title}</span>
                  </button>{" "}
                  {agent.prNumber !== undefined ? (
                    <FactoryPrChip url={agent.prUrl} number={agent.prNumber} remote={agent.remote} />
                  ) : null}
                  <span className="factory-timeline__agent-meta">
                    <FactoryHostBadge
                      instanceId={agent.instanceId}
                      instanceLabel={agent.instanceLabel}
                      peerStatus={agent.peerStatus}
                    />{" "}
                    <span>{agent.role}</span>{" "}
                    <span className="factory-timeline__mono">{agent.elapsedLabel}</span>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="factory-timeline__agents-empty">
          {filter === "pr" ? "No active agents on a pull request." : "No active agents running right now."}
        </p>
      )}
    </section>
  );
});

function CalloutIcon({ icon }: { icon: FactoryTimelineCallout["icon"] }) {
  if (icon === "check") return <CheckIcon size={12} />;
  if (icon === "ban") return <BanIcon size={12} />;
  return <HourglassIcon size={12} />;
}

const DwellSummaryBand = memo(function DwellSummaryBand(props: { projection: FactoryTimelineProjection }) {
  const { projection } = props;
  const { totals, callouts, prCount, localCount, spanHours } = projection;
  const headingId = useId();
  const barLabel = totals.totalMs > 0
    ? FACTORY_DWELL_BUCKETS.map((bucket) => {
        const pct = Math.round((totals.byBucketMs[bucket.key] / totals.totalMs) * 100);
        return `${bucket.label} ${pct}%`;
      }).join(", ")
    : "No observed dwell time";
  const dwellLocalItems = projection.groups
    .filter((group) => group.key === "local")
    .flatMap((group) => group.rows.map((item) => item.row.localItem))
    .filter((local): local is NonNullable<typeof local> => Boolean(local));
  const dwellPrePrLabels = resolveFactoryPrePrHostLabels(dwellLocalItems);
  const localThreadLabel = formatFactoryPrePrThreadCount(localCount, dwellPrePrLabels);
  const scopeCountLabel = localCount > 0
    ? prCount > 0
      ? `${prCount} ${prCount === 1 ? "PR" : "PRs"} and ${localThreadLabel}`
      : localThreadLabel
    : `${prCount} ${prCount === 1 ? "PR" : "PRs"}`;

  return (
    <section className="factory-timeline__dwell" aria-labelledby={headingId}>
      <div className="factory-timeline__dwell-top">
        <h2 id={headingId}>Where the last {spanHours} hours went</h2>
        <span className="factory-timeline__dwell-aside">
          {formatDwellDurationMs(totals.totalMs)} across {scopeCountLabel} ·{" "}
          {totals.waitingPercent}% waiting · computed from observed transitions
        </span>
      </div>

      <div className="factory-timeline__dwell-bar" role="img" aria-label={barLabel}>
        {totals.totalMs > 0 ? (
          FACTORY_DWELL_BUCKETS.map((bucket) => {
            const ms = totals.byBucketMs[bucket.key];
            if (ms <= 0) return null;
            return (
              <span
                key={bucket.key}
                className="factory-timeline__dwell-seg"
                data-bucket={bucket.key}
                style={{ flex: ms }}
              />
            );
          })
        ) : (
          <span className="factory-timeline__dwell-seg factory-timeline__dwell-seg--empty" />
        )}
      </div>

      <ul className="factory-timeline__dwell-legend">
        {FACTORY_DWELL_BUCKETS.map((bucket) => {
          const ms = totals.byBucketMs[bucket.key];
          const pct = totals.totalMs > 0 ? Math.round((ms / totals.totalMs) * 100) : 0;
          return (
            <li key={bucket.key}>
              <span className="factory-timeline__swatch" data-bucket={bucket.key} aria-hidden="true" />
              <span>{bucket.label}</span>
              <b>{formatDwellDurationMs(ms)}</b>
              <span className="factory-timeline__dwell-pct">{pct}%</span>
            </li>
          );
        })}
      </ul>

      {callouts.length > 0 ? (
        <div className="factory-timeline__dwell-callouts">
          {callouts.map((callout) => (
            <FactoryChip key={callout.key} tone={callout.tone} icon={<CalloutIcon icon={callout.icon} />}>
              {callout.text}
            </FactoryChip>
          ))}
        </div>
      ) : null}
    </section>
  );
});

const MODIFIER_KEYS = new Set(["Alt", "AltGraph", "CapsLock", "Control", "Fn", "Meta", "Shift"]);

/**
 * Whether `target` lies in a menu popup, such as a PR chip's context menu: a
 * portal on `document.body`, outside the grid, that a row opened.
 */
function isMenuTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("[role='menu']") !== null;
}

/** Whether `target` lies on a row or lane of the Timeline grid `grid`. */
function isTimelineRowTarget(grid: HTMLElement | null, target: EventTarget | null): boolean {
  if (!grid || !(target instanceof Element) || !grid.contains(target)) return false;
  return target.closest(".factory-timeline__row, .factory-timeline__lane") !== null;
}

const TimelineRowLeft = memo(function TimelineRowLeft(props: {
  item: FactoryTimelineRow;
  selected: boolean;
  hovered: boolean;
  tooltipId?: string;
  onSelect: (row: FactoryRow) => void;
  onPointerEnter: (item: FactoryTimelineRow, target: HTMLElement) => void;
  onPointerLeave: (rowKey: string, nextTarget: EventTarget | null) => void;
  onFocusRow: (item: FactoryTimelineRow, target: HTMLElement) => void;
  onBlurRow: (rowKey: string) => void;
  onFocusOut: (nextTarget: EventTarget | null, leaving: EventTarget) => void;
  onChipHover: (item: FactoryTimelineRow, hovered: boolean) => void;
  onChipFocus: () => void;
}) {
  const {
    item,
    selected,
    hovered,
    tooltipId,
    onSelect,
    onPointerEnter,
    onPointerLeave,
    onFocusRow,
    onBlurRow,
    onFocusOut,
    onChipHover,
    onChipFocus,
  } = props;
  const rowRef = useRef<HTMLDivElement>(null);
  const prNumber = item.row.pr?.number ?? item.row.run?.prNumber;
  const prUrl = item.row.pr?.url ?? item.row.run?.prUrl;
  const prSummary = useMemo(
    () => (item.row.pr ? factoryPrSummary(item.row.pr, item.row.evidence) : undefined),
    [item.row.pr, item.row.evidence],
  );
  const trailingMeta = item.runningChecksCount > 0
    ? `${item.runningChecksCount} running`
    : (item.issueKey ?? "");

  // The select button covers the title band only: the PR chip in the meta
  // line is its own control (a button inside a button is invalid and
  // unoperable), and other clicks on the 58px row select it. The row, not the
  // button, carries the hover card, so it shows anywhere on the row and yields
  // to the PR card while the pointer rests on the chip.
  return (
    <div
      ref={rowRef}
      className="factory-timeline__row"
      data-hover={hovered ? "true" : undefined}
      data-current={selected ? "true" : undefined}
      onClick={(event) => {
        if (!isFactoryCardControlClick(event)) onSelect(item.row);
      }}
      onMouseEnter={(event) => onPointerEnter(item, event.currentTarget)}
      onMouseLeave={(event) => onPointerLeave(item.row.key, event.relatedTarget)}
      onFocus={(event) => {
        if (event.target instanceof Element && event.target.closest("[data-factory-pr-chip]")) onChipFocus();
      }}
      onBlur={(event) => onFocusOut(event.relatedTarget, event.target)}
    >
      {item.row.localItem ? (
        <BranchIcon size={14} className="factory-timeline__row-icon" />
      ) : (
        <PullRequestIcon size={14} className="factory-timeline__row-icon" />
      )}
      <button
        type="button"
        className="factory-timeline__row-open"
        data-row-key={item.row.key}
        data-pr-number={prNumber}
        aria-expanded={selected}
        aria-controls={selected ? "factory-drawer" : undefined}
        aria-current={selected ? "true" : undefined}
        aria-describedby={tooltipId}
        onClick={() => onSelect(item.row)}
        onFocus={() => onFocusRow(item, rowRef.current!)}
        onBlur={() => onBlurRow(item.row.key)}
      >
        <span className="factory-timeline__row-title" title={item.row.title}>
          {item.row.title}
        </span>
      </button>{" "}
      <span className="factory-timeline__row-status" data-tone={item.statusTone}>
        {item.statusLabel}
      </span>{" "}
      <span className="factory-timeline__row-meta">
        {prNumber !== undefined ? (
          <FactoryPrChip
            url={prUrl}
            number={prNumber}
            summary={prSummary}
            remote={Boolean(item.ownerHost.instanceId) || isFactoryRowRemotePeer(item.row)}
            onHoverChange={(chipHovered) => onChipHover(item, chipHovered)}
          />
        ) : item.row.localItem ? (
          <span className="factory-timeline__local-branch factory-mono">
            {item.row.localItem.branch || "HEAD"} · no PR
          </span>
        ) : (
          <span>{item.row.branch ? "Branch" : "Run"}</span>
        )}{" "}
        <FactoryHostBadge
          instanceId={item.ownerHost.instanceId}
          instanceLabel={item.ownerHost.instanceLabel}
          peerStatus={item.ownerHost.peerStatus}
        />{" "}
        <span>{item.ownerRole}</span>
        {trailingMeta ? (
          <>{" "}<span className="factory-timeline__row-meta-end">{trailingMeta}</span></>
        ) : null}
      </span>
    </div>
  );
});

function EventMarkIcon({ kind }: { kind: FactoryTimelineEventMark["kind"] }) {
  if (kind === "queue") return <MergeQueueIcon size={11} />;
  if (kind === "merge") return <MergeIcon size={11} />;
  if (kind === "deploy-run") return <ClockIcon size={11} />;
  return <PackageIcon size={11} />;
}

const TimelineLaneRight = memo(function TimelineLaneRight(props: {
  item: FactoryTimelineRow;
  selected: boolean;
  hovered: boolean;
  onSelect: (row: FactoryRow) => void;
  onEnter: (item: FactoryTimelineRow, target: HTMLElement) => void;
  onLeave: (rowKey: string, nextTarget: EventTarget | null) => void;
}) {
  const { item, selected, hovered, onSelect, onEnter, onLeave } = props;

  return (
    <div
      className="factory-timeline__lane"
      data-lane-key={item.row.key}
      aria-current={selected ? "true" : undefined}
      data-hover={hovered ? "true" : undefined}
      onClick={() => onSelect(item.row)}
      onMouseEnter={(event) => onEnter(item, event.currentTarget)}
      onMouseLeave={(event) => onLeave(item.row.key, event.relatedTarget)}
    >
      {item.segments.map((seg, index) => (
        <span
          key={`${seg.bucket}:${index}`}
          className="factory-timeline__bar"
          data-bucket={seg.bucket}
          style={{ "--s": seg.startHours, "--d": seg.durationHours } as CSSProperties}
        >
          {seg.label ? <span className="factory-timeline__bar-label">{seg.label}</span> : null}
        </span>
      ))}

      {item.ciBars.map((bar) => (
        <span
          key={bar.name}
          className="factory-timeline__ci"
          data-state={bar.state}
          style={{
            "--s": bar.startHours,
            "--d": bar.durationHours,
            "--eta": bar.estimate?.etaHours ?? 0,
          } as CSSProperties}
          title={bar.estimate ? bar.estimate.tooltip : bar.name}
        >
          {bar.state === "run" && bar.estimate ? (
            <>
              <span className="factory-timeline__ci-eta" aria-hidden="true" />
              <span className="factory-timeline__ci-etalabel" title={bar.estimate.tooltip}>
                {bar.estimate.label}
              </span>
            </>
          ) : null}
        </span>
      ))}

      {item.tasks.map((task, index) => (
        <span
          key={`${task.role}:${index}`}
          className="factory-timeline__task"
          data-role={task.role}
          data-live={task.live ? "true" : "false"}
          style={{ "--s": task.startHours, "--d": task.durationHours } as CSSProperties}
          title={`${task.role} · ${task.hostLabel}`}
        />
      ))}

      {item.marks.map((mark) => (
        <span
          key={`${mark.kind}:${mark.atHours}`}
          className="factory-timeline__mark"
          data-kind={mark.kind}
          style={{ "--s": mark.atHours } as CSSProperties}
          title={mark.label}
          role="img"
          aria-label={mark.label}
        >
          <EventMarkIcon kind={mark.kind} />
        </span>
      ))}

      {item.tailLabel ? (
        <span className="factory-timeline__tail" data-tone={item.tailTone}>
          {item.tailLabel}
        </span>
      ) : null}
    </div>
  );
});

function TimelineHoverCard({ item }: { item: FactoryTimelineRow }) {
  const prNumber = item.row.pr?.number ?? item.row.run?.prNumber;
  const runningBar = (item.activeEstimate
    ? item.ciBars.find((bar) => bar.state === "run" && bar.estimate === item.activeEstimate)
    : undefined) ?? item.ciBars.find((bar) => bar.state === "run");
  const titlePrefix = prNumber !== undefined ? `#${prNumber} · ` : "";

  return (
    <div className="factory-timeline__hovercard-body">
      <h4>{titlePrefix}{item.row.title}</h4>
      <dl className="factory-timeline__kv">
        <dt>Owner</dt>
        <dd>{item.ownerRole} · {item.ownerHost.label}</dd>
        {item.ownerHarness ? (
          <>
            <dt>Harness</dt>
            <dd>{item.ownerHarness}</dd>
          </>
        ) : null}
        <dt>Now</dt>
        <dd>{item.statusLabel}</dd>
        {runningBar ? (
          <>
            <dt>Estimate</dt>
            <dd>
              {runningBar.estimate
                ? `${runningBar.estimate.label} · median ${formatDwellDurationMs(runningBar.estimate.medianMs)} of last ${runningBar.estimate.sampleCount} runs. Historical median estimate, not a guarantee.`
                : `running ${formatDwellDurationMs(runningBar.elapsedMs)} · fewer than 5 past runs, no ETA.`}
            </dd>
          </>
        ) : null}
        {item.issueKey ? (
          <>
            <dt>Issue</dt>
            <dd>{item.issueKey}</dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}

const TimelineFooterBar = memo(function TimelineFooterBar(props: {
  observedAt?: number;
  pending?: boolean;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onJumpNow: () => void;
}) {
  return (
    <div className="factory-timeline__footer">
      <div className="factory-timeline__zoom" role="group" aria-label="Timeline zoom">
        <button
          type="button"
          className="factory-icon-button"
          aria-label="Zoom out"
          onClick={props.onZoomOut}
        >
          <ZoomOutIcon size={14} />
        </button>
        <button
          type="button"
          className="factory-icon-button"
          aria-label="Zoom in"
          onClick={props.onZoomIn}
        >
          <ZoomInIcon size={14} />
        </button>
        <button
          type="button"
          className="factory-toolbar-button factory-timeline__now-btn"
          onClick={props.onJumpNow}
        >
          Now
        </button>
      </div>

      <span className="factory-timeline__legend-inline" data-testid="factory-timeline-bucket-legend">
        <span><i className="factory-timeline__swatch-bar" data-bucket="agent" aria-hidden="true" />agent</span>
        <span><i className="factory-timeline__swatch-bar" data-bucket="ci" aria-hidden="true" />CI</span>
        <span><i className="factory-timeline__swatch-bar" data-bucket="review" aria-hidden="true" />review</span>
        <span><i className="factory-timeline__swatch-bar" data-bucket="you" aria-hidden="true" />you</span>
        <span><i className="factory-timeline__swatch-bar" data-bucket="blocked" aria-hidden="true" />blocked</span>
      </span>

      <span className="factory-timeline__legend-divider" aria-hidden="true" />

      <span className="factory-timeline__legend-inline">
        <span><i className="factory-timeline__task-swatch" data-role="impl" aria-hidden="true" />impl</span>
        <span><i className="factory-timeline__task-swatch" data-role="review" aria-hidden="true" />review</span>
        <span><i className="factory-timeline__task-swatch" data-role="fix" aria-hidden="true" />fix</span>
        <span>dashed = estimated remaining (historical median)</span>
      </span>

      <span className="factory-project-bar__spacer" />

      <span className="factory-timeline__freshness" data-revalidating={props.pending ? "true" : "false"}>
        {props.observedAt !== undefined ? (
          <>
            <FactoryObservationTime label="Painted from cache" value={props.observedAt} />
            {props.pending ? <span className="factory-harness"> · revalidating</span> : null}
          </>
        ) : props.pending ? (
          <span className="factory-harness">Revalidating…</span>
        ) : null}
      </span>
    </div>
  );
});
