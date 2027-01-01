import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { SignalCount } from "../../components/SignalCount";
import { ChevronDownIcon } from "../../icons/ChevronDownIcon";
import { ChevronRightIcon } from "../../icons/ChevronRightIcon";
import { ClockIcon } from "../../icons/ClockIcon";
import { BranchIcon } from "../../icons";
import { ThreadIcon } from "../../icons/ThreadIcon";
import { formatFullTimestamp, formatRelativeTime } from "../navigation/thread-time";
import { factoryPrSummary } from "./factory-pr-summary";
import { FactoryPrChip, isFactoryCardControlClick, isFactoryRowRemotePeer } from "./FactoryPrChip";
import { FactoryTrackerLink } from "./FactoryTrackerLink";
import { factoryExternalTrackerName } from "./factory-external-url";
import { FactoryRepoPill } from "./FactoryQueueView";
import { FactoryTrackView } from "./FactoryTrackView";
import {
  resolveFactoryPrePrHostLabels,
  resolveFactoryPrePrItemHostLabel,
} from "./factory-prepr-state";
import {
  FACTORY_PRIMARY_KANBAN_COLUMNS,
  factoryCardStatus,
  factoryKanbanRailColumn,
  factoryKanbanRailColumns,
  factoryTrack,
  partitionKanbanRows,
  type FactoryKanbanColumn,
  type FactoryRow,
} from "./factory-board";

export function FactoryKanbanView(props: {
  rows: readonly FactoryRow[];
  selectedKey?: string;
  preparedPrUrls?: ReadonlySet<string>;
  projectLabelsByRowKey?: ReadonlyMap<string, string>;
  remoteOnlyHostLabel?: string;
  isRemoteOnly?: boolean;
  /**
   * The detail drawer is open beside the board. The four columns would wrap
   * out of sight in the narrowed pane, so the board becomes a rail showing
   * the selected card's own column.
   */
  drawerOpen?: boolean;
  onSelect: (row: FactoryRow) => void;
}) {
  const columns = partitionKanbanRows(props.rows);
  const prePrHostLabels = resolveFactoryPrePrHostLabels(
    columns["Local · pre-PR"]
      .map((row) => row.localItem)
      .filter((item): item is NonNullable<typeof item> => Boolean(item)),
    {
      remoteOnlyHostLabel: props.remoteOnlyHostLabel,
      isRemoteOnly: props.isRemoteOnly,
    },
  );
  const { drawerOpen, selectedKey } = props;
  const [railChoice, setRailChoice] = useState<{ selectedKey: string | undefined; column: FactoryKanbanColumn }>();
  // A column picked from the switcher lasts only while the drawer stays open.
  if (!drawerOpen && railChoice) setRailChoice(undefined);
  const railColumn = drawerOpen ? factoryKanbanRailColumn(columns, selectedKey, railChoice) : undefined;
  const railColumns = factoryKanbanRailColumns(columns);
  const gridRef = useRef<HTMLDivElement>(null);
  const pendingRailFocus = useRef<number | undefined>(undefined);
  const primaryCount = FACTORY_PRIMARY_KANBAN_COLUMNS.reduce((sum, column) => sum + columns[column].length, 0);
  const snoozedRows = columns["Snoozed / Intake"];
  const [snoozedOverride, setSnoozedOverride] = useState<boolean | null>(null);
  const snoozedExpanded = snoozedOverride ?? (primaryCount === 0 && snoozedRows.length > 0);
  const snoozedPrCount = snoozedRows.filter((row) =>
    Boolean(row.pr?.localState?.snoozed && !row.pr.localState.agentRunning && row.run?.status !== "active"),
  ).length;
  const intakeCount = snoozedRows.filter((row) => row.lane === "Intake").length;
  const otherCount = Math.max(0, snoozedRows.length - snoozedPrCount - intakeCount);

  const snoozedHint = [
    snoozedPrCount > 0 ? `${snoozedPrCount} snoozed` : "",
    intakeCount > 0 ? `${intakeCount} intake` : "",
    otherCount > 0 ? `${otherCount} other` : "",
  ].filter(Boolean).join(" · ");

  // A rail anchored on a selected shelf card keeps the shelf open, however the
  // card was selected, so closing the drawer can return focus to it.
  const railOnShelfCard = railColumn === "Snoozed / Intake" && snoozedRows.some((row) => row.key === selectedKey);
  if (railOnShelfCard && snoozedOverride !== true) setSnoozedOverride(true);

  // The switcher and column header stick to the top of the pane; the header
  // sits below the switcher, which wraps to more lines in a narrow rail.
  const railActive = Boolean(railColumn);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const switcher = grid?.querySelector<HTMLElement>(".factory-kanban-rail__switcher");
    if (!grid || !switcher) return;
    const measure = () => grid.style.setProperty("--factory-rail-switcher", `${switcher.offsetHeight}px`);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(switcher);
    return () => observer.disconnect();
  }, [railActive]);

  // Keep the selected card in view below the sticky switcher and column header.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid || !railColumn) return;
    const header = grid.querySelector<HTMLElement>(".factory-kanban-column__header");
    grid.style.setProperty("--factory-rail-header", `${header?.offsetHeight ?? 0}px`);
    const cards = Array.from(grid.querySelectorAll<HTMLElement>("[data-row-key]"));
    const pending = pendingRailFocus.current;
    pendingRailFocus.current = undefined;
    const focusTarget = pending === undefined ? undefined : cards[Math.min(pending, cards.length - 1)];
    focusTarget?.focus({ preventScroll: true });
    const card = focusTarget ?? cards.find((candidate) => candidate.dataset.rowKey === selectedKey) ?? cards[0];
    card?.scrollIntoView?.({ block: "nearest" });
  }, [railColumn, selectedKey]);

  // ArrowLeft / ArrowRight move the rail to the neighbouring column that has
  // cards, keeping the row position, as they move across the full board.
  function moveRail(event: KeyboardEvent<HTMLDivElement>) {
    if (!railColumn || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    const card = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-row-key]") : null;
    if (!card) return;
    event.stopPropagation();
    const order = railColumns.filter((column) => column === railColumn || columns[column].length > 0);
    const next = order[order.indexOf(railColumn) + (event.key === "ArrowLeft" ? -1 : 1)];
    if (!next) return;
    event.preventDefault();
    pendingRailFocus.current = Math.max(0, columns[railColumn].findIndex((row) => row.key === card.dataset.rowKey));
    setRailChoice({ selectedKey, column: next });
  }

  return (
    <div className="factory-kanban-shell">
      {/* One keyed list in both layouts, so the selected column and card keep
          their elements when the drawer opens. */}
      <div
        className="factory-kanban-grid"
        data-layout={railColumn ? "rail" : "board"}
        ref={gridRef}
        onKeyDown={railColumn ? moveRail : undefined}
      >
        {railColumn ? (
          <div key="switcher" className="factory-kanban-rail__switcher" role="group" aria-label="Board columns">
            {railColumns.map((column) => (
              <button
                key={column}
                type="button"
                className="factory-filter"
                aria-pressed={column === railColumn}
                aria-controls="factory-kanban-rail-column"
                data-hot={column === "Needs you" && columns[column].length > 0}
                onClick={() => setRailChoice({ selectedKey, column })}
              >
                <span className="factory-column-mark" data-column={column} aria-hidden="true" />
                {column === "Local · pre-PR" ? prePrHostLabels.railLabel : RAIL_LABEL[column]}{" "}
                <span className="factory-filter-count">{columns[column].length}</span>
              </button>
            ))}
          </div>
        ) : null}
        {(railColumn ? [railColumn] : FACTORY_PRIMARY_KANBAN_COLUMNS).map((column) => (
          <FactoryKanbanColumnView
            key={column}
            column={column}
            displayLabel={column === "Local · pre-PR" ? prePrHostLabels.columnLabel : column}
            emptyCopy={column === "Local · pre-PR" ? prePrHostLabels.emptyCopy : EMPTY_COLUMN_COPY[column]}
            rows={columns[column]}
            selectedKey={selectedKey}
            preparedPrUrls={props.preparedPrUrls}
            projectLabelsByRowKey={props.projectLabelsByRowKey}
            onSelect={props.onSelect}
            id={railColumn ? "factory-kanban-rail-column" : undefined}
          />
        ))}
      </div>

      {railColumn === "Snoozed / Intake" ? null : (
        <div className="factory-snoozed-shelf" data-empty={snoozedRows.length === 0}>
          <button
            type="button"
            className="factory-snoozed-toggle"
            aria-expanded={snoozedExpanded}
            aria-controls="factory-snoozed-tray"
            onClick={() => setSnoozedOverride(!snoozedExpanded)}
          >
            <span className="factory-snoozed-toggle__left">
              {snoozedExpanded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
              <span className="factory-snoozed-toggle__title">Snoozed / Intake</span>
              <SignalCount
                count={snoozedRows.length}
                tone="idle"
                indicator={<span className="factory-column-mark" data-column="Snoozed / Intake" />}
              />
            </span>
            {snoozedHint ? <span className="factory-snoozed-toggle__hint">{snoozedHint}</span> : null}
          </button>

          {snoozedExpanded ? (
            <section
              id="factory-snoozed-tray"
              className="factory-snoozed-tray"
              aria-label="Snoozed / Intake"
              data-kanban-column="Snoozed / Intake"
            >
              {snoozedRows.length ? (
                <ul className="factory-snoozed-list">
                  {snoozedRows.map((row) => (
                    <li key={row.key}>
                      <FactoryKanbanCard
                        row={row}
                        column="Snoozed / Intake"
                        selected={selectedKey === row.key}
                        prepared={Boolean(row.pr?.url && props.preparedPrUrls?.has(normalizeFactoryPrUrl(row.pr.url) ?? row.pr.url.toLowerCase()))}
                        projectLabel={props.projectLabelsByRowKey?.get(row.key)}
                        onSelect={props.onSelect}
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="factory-column-empty">No snoozed pull requests or untriaged intake items.</p>
              )}
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}

const RAIL_LABEL: Record<FactoryKanbanColumn, string> = {
  "Needs you": "Needs you",
  "Local · pre-PR": "Local",
  "Draft / Building": "Draft",
  "Checks & Review": "Checks & Review",
  "Ready to land": "Ready to land",
  "Snoozed / Intake": "Snoozed",
};

function FactoryKanbanColumnView(props: {
  column: FactoryKanbanColumn;
  displayLabel: string;
  emptyCopy: string;
  rows: readonly FactoryRow[];
  selectedKey?: string;
  preparedPrUrls?: ReadonlySet<string>;
  projectLabelsByRowKey?: ReadonlyMap<string, string>;
  onSelect: (row: FactoryRow) => void;
  id?: string;
}) {
  const { column, displayLabel, emptyCopy, rows } = props;
  const tone = rows.length > 0 && column === "Needs you" ? "active" : "idle";
  return (
    <section id={props.id} className="factory-kanban-column" aria-label={displayLabel} data-kanban-column={column}>
      <header className="factory-kanban-column__header">
        <h2>
          <span>{displayLabel}</span>
          <SignalCount
            count={rows.length}
            tone={tone}
            indicator={<span className="factory-column-mark" data-column={column} />}
          />
        </h2>
      </header>
      {rows.length ? (
        <ul className="factory-kanban-cards">
          {rows.map((row) => (
            <li key={row.key}>
              <FactoryKanbanCard
                row={row}
                column={column}
                selected={props.selectedKey === row.key}
                prepared={Boolean(row.pr?.url && props.preparedPrUrls?.has(normalizeFactoryPrUrl(row.pr.url) ?? row.pr.url.toLowerCase()))}
                projectLabel={props.projectLabelsByRowKey?.get(row.key)}
                onSelect={props.onSelect}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="factory-column-empty">{emptyCopy}</p>
      )}
    </section>
  );
}

const EMPTY_COLUMN_COPY: Record<FactoryKanbanColumn, string> = {
  "Needs you": "All clear",
  "Local · pre-PR": "No local branches in progress",
  "Draft / Building": "No drafts or active builds",
  "Checks & Review": "Nothing waiting on checks or review",
  "Ready to land": "Nothing ready to land",
  "Snoozed / Intake": "No snoozed or intake items",
};

function cardReferenceBadge(row: FactoryRow): string {
  if (row.pr) return `#${row.pr.number}`;
  if (row.run?.referenceLabel) return row.run.referenceLabel;
  if (row.branch) {
    const peerHost = resolveFactoryPrePrItemHostLabel(row.localItem);
    return peerHost ? `${peerHost} branch` : "Local branch";
  }
  return row.context;
}

function linkedThreadCount(row: FactoryRow): number {
  const localCount = row.pr?.localState?.threads.length ?? 0;
  if (localCount > 0) return localCount;
  if (!row.run) return 0;
  const runRefs = Object.values(row.run.threads).filter((ref): ref is string => Boolean(ref));
  return new Set(runRefs).size;
}

function FactoryKanbanCard(props: {
  row: FactoryRow;
  column: FactoryKanbanColumn;
  selected: boolean;
  prepared?: boolean;
  projectLabel?: string;
  onSelect: (row: FactoryRow) => void;
}) {
  const { row, column, selected, prepared, projectLabel } = props;
  // The select button is described by the card's facts, not by the PR chip
  // (its name is "Open … in browser", which would misdescribe the button).
  const factsId = useId();
  // One summary per PR revision: a fresh object each render would defeat the
  // chip's memo and re-render every chip on the board per selection.
  const prSummary = useMemo(() => (row.pr ? factoryPrSummary(row.pr, row.evidence) : undefined), [row.pr, row.evidence]);
  const localItem = row.localItem;
  if (localItem) {
    const ahead = localItem.git.baseAheadCommitCount ?? localItem.git.unpushedCommits;
    const behind = localItem.git.baseBehindCommitCount ?? (localItem.git.isBehindBase ? 1 : 0);
    const visibleBadges = localItem.badges.slice(0, 3);
    const extraBadges = Math.max(0, localItem.badges.length - visibleBadges.length);
    return (
      <div
        className="factory-card factory-card--local"
        data-column={column}
        data-local="true"
        data-selected={selected || undefined}
        onClick={(event) => {
          if (!isFactoryCardControlClick(event)) props.onSelect(row);
        }}
      >
        <button
          type="button"
          className="factory-card__open"
          data-row-key={row.key}
          aria-expanded={selected}
          aria-controls={selected ? "factory-drawer" : undefined}
          onClick={() => props.onSelect(row)}
        >
          <strong className="factory-card-title">{localItem.title}</strong>
        </button>
        <span className="factory-card-details">
          <span className="factory-card-badges">
            {projectLabel ? <><FactoryRepoPill label={projectLabel} />{" "}</> : null}
            <span className="factory-branch-chip factory-branch-chip--sm factory-mono">
              <BranchIcon size={11} />
              <span>{localItem.detached ? "HEAD" : (localItem.branch ?? "HEAD")}</span>
            </span>{" "}
            <span
              className="factory-reason-pill"
              data-local="true"
              data-pill-kind={localItem.disposition.pillKind}
            >
              {localItem.disposition.pill}
            </span>
          </span>
          <span className="factory-local-meter-row">
            <span className="factory-step-meter" aria-label={`${localItem.plan.length} workflow steps`}>
              {localItem.plan.map((entry) => (
                <span
                  key={entry.step.id}
                  className="factory-step-meter__seg"
                  data-status={entry.status}
                  title={`${entry.step.label}: ${entry.status}`}
                />
              ))}
            </span>
            <span className="factory-local-stats factory-mono">
              {localItem.git.dirtyAdditions > 0 || localItem.git.dirtyDeletions > 0 ? (
                <>
                  <span className="factory-stat-add">+{localItem.git.dirtyAdditions}</span>{" "}
                  <span className="factory-stat-del">−{localItem.git.dirtyDeletions}</span>{" "}
                </>
              ) : null}
              {ahead > 0 ? <span className="factory-stat-ahead">↑{ahead}</span> : null}
              {behind > 0 ? <>{" "}<span className="factory-stat-behind">↓{behind}</span></> : null}
            </span>
            {localItem.peer ? (
              <span className="factory-peer-pill">{localItem.peer.instanceLabel}</span>
            ) : null}
          </span>
          {visibleBadges.length > 0 ? (
            <span className="factory-card-step-badges">
              {visibleBadges.map((badge) => (
                <span key={badge.stepId} className="factory-step-badge" data-stale={badge.stale ? "true" : "false"}>
                  {badge.stale ? "↻" : "✓"} {badge.label}
                </span>
              ))}
              {extraBadges > 0 ? <span className="factory-step-badge" data-neutral="true">+{extraBadges}</span> : null}
            </span>
          ) : null}
        </span>
      </div>
    );
  }
  const status = factoryCardStatus(row);
  const activity = row.pr?.activity;
  const localState = row.pr?.localState;
  const threads = linkedThreadCount(row);
  const remoteOwner = localState?.threads.find((thread) => thread.running && thread.instanceId)
    ?? localState?.threads.find((thread) => Boolean(thread.instanceId));
  const remoteHostLabel = remoteOwner ? (remoteOwner.instanceLabel ?? remoteOwner.instanceId) : undefined;
  const remoteOffline = Boolean(remoteOwner?.peerStatus && remoteOwner.peerStatus !== "connected");
  const agentActive = Boolean(localState?.agentRunning || row.run?.status === "active");
  const isSnoozed = Boolean(localState?.snoozed && !localState.agentRunning && row.run?.status !== "active");
  const size = activity?.size;
  const hasFooterMeta = Boolean(activity?.author || activity?.updatedAt !== undefined || size || threads > 0 || isSnoozed);
  const showRole = Boolean(row.role && !status.label.startsWith(row.role));
  const showPrepared = Boolean(prepared && !agentActive && row.pr?.lifecycle === "open");
  const describedBy = [
    `${factsId}-status`,
    remoteHostLabel ? `${factsId}-host` : "",
    showRole ? `${factsId}-role` : "",
    showPrepared ? `${factsId}-prepared` : "",
    `${factsId}-pipeline`,
    hasFooterMeta ? `${factsId}-footer` : "",
  ].filter(Boolean).join(" ");

  // The card's select control covers its title band only. The PR chip below
  // it is its own control, and a button inside a button is neither valid nor
  // operable (axe `nested-interactive`); other clicks on the card select it.
  return (
    <div
      className="factory-card"
      data-column={column}
      data-selected={selected || undefined}
      onClick={(event) => {
        if (!isFactoryCardControlClick(event)) props.onSelect(row);
      }}
    >
      <button
        type="button"
        className="factory-card__open"
        data-row-key={row.key}
        data-pr-number={row.pr?.number}
        aria-expanded={selected}
        aria-controls={selected ? "factory-drawer" : undefined}
        aria-describedby={describedBy}
        onClick={() => props.onSelect(row)}
      >
        <strong className="factory-card-title">{row.title}</strong>{" "}
        <span className="factory-sr">{cardReferenceBadge(row)}</span>
      </button>

      <span className="factory-card-details">
        <span className="factory-card-badges">
          {projectLabel ? <><FactoryRepoPill label={projectLabel} />{" "}</> : null}
          {row.pr ? (
            <FactoryPrChip
              url={row.pr.url}
              number={row.pr.number}
              summary={prSummary}
              remote={isFactoryRowRemotePeer(row)}
            />
          ) : (
            <FactoryTrackerLink
              url={row.run?.source.kind === "issue" || row.run?.source.kind === "red_main" ? row.run.source.url : undefined}
              label={cardReferenceBadge(row)}
              trackerName={
                row.run?.source.kind === "issue"
                  ? factoryExternalTrackerName(row.run.source.workItem.provider)
                  : row.run?.source.kind === "red_main"
                    ? "GitHub"
                    : undefined
              }
              className="factory-card-ref"
              stopPropagation
            />
          )}{" "}
          <span className="factory-card-pill" data-tone={status.tone} id={`${factsId}-status`}>
            {agentActive ? <span className="factory-card-live-dot" aria-hidden="true" /> : null}
            {status.label}
          </span>{" "}
          {remoteHostLabel ? (
            <span className="factory-card-pill" data-tone={remoteOffline ? "warning" : "neutral"} id={`${factsId}-host`}>
              {remoteOffline ? `${remoteHostLabel} · offline` : remoteHostLabel}
            </span>
          ) : null}
          {showRole ? (
            <span className="factory-role-chip" id={`${factsId}-role`}>
              <span className="factory-role-dot" aria-hidden="true" />
              {row.role}
            </span>
          ) : null}
          {showPrepared ? (
            <span className="factory-card-pill" data-tone="info" id={`${factsId}-prepared`}>Prepared</span>
          ) : null}
        </span>{" "}

        <span className="factory-card-pipeline" id={`${factsId}-pipeline`}>
          <FactoryTrackView track={factoryTrack(row)} compact />{" "}
          <span className="factory-row-reason factory-card-reason">{row.reason}</span>
        </span>{" "}

        {hasFooterMeta ? (
          <span className="factory-card-footer" id={`${factsId}-footer`}>
            <span className="factory-card-meta">
              {activity?.author ? <span className="factory-card-author">{activity.author} </span> : null}
              {activity?.updatedAt !== undefined ? (
                <time
                  dateTime={new Date(activity.updatedAt).toISOString()}
                  title={`Updated ${formatFullTimestamp(activity.updatedAt)}`}
                >
                  {formatRelativeTime(activity.updatedAt)}{" "}
                </time>
              ) : null}
              {size ? (
                <span className="factory-card-diff">
                  <span aria-hidden="true">+{size.additions} −{size.deletions}</span>
                  <span className="factory-sr">{size.additions} lines added, {size.deletions} removed</span>{" "}
                </span>
              ) : null}
            </span>

            {threads > 0 || isSnoozed ? (
              <span className="factory-card-cues">
                {isSnoozed ? (
                  <span className="factory-card-cue" title="Snoozed thread">
                    <ClockIcon size={12} />
                    <span className="factory-sr">Snoozed </span>
                  </span>
                ) : null}
                {threads > 0 ? (
                  <span
                    className="factory-card-cue"
                    data-running={agentActive || undefined}
                    title={
                      agentActive
                        ? `${threads} linked ${threads === 1 ? "thread" : "threads"} · agent running`
                        : localState?.settled
                          ? `${threads} linked ${threads === 1 ? "thread" : "threads"} · settled`
                          : `${threads} linked ${threads === 1 ? "thread" : "threads"}`
                    }
                  >
                    <ThreadIcon size={12} />
                    <span>{threads}</span>
                    <span className="factory-sr">
                      {" "}linked {threads === 1 ? "thread" : "threads"}{agentActive ? ", running" : localState?.settled ? ", settled" : ""}
                    </span>
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </div>
  );
}
