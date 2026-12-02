import { useState } from "react";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { SignalCount } from "../../components/SignalCount";
import { ChevronDownIcon } from "../../icons/ChevronDownIcon";
import { ChevronRightIcon } from "../../icons/ChevronRightIcon";
import { ClockIcon } from "../../icons/ClockIcon";
import { ThreadIcon } from "../../icons/ThreadIcon";
import { formatFullTimestamp, formatRelativeTime } from "../navigation/thread-time";
import { FactoryTrackView } from "./FactoryTrackView";
import {
  FACTORY_PRIMARY_KANBAN_COLUMNS,
  factoryCardStatus,
  factoryTrack,
  partitionKanbanRows,
  type FactoryKanbanColumn,
  type FactoryRow,
} from "./factory-board";

export function FactoryKanbanView(props: {
  rows: readonly FactoryRow[];
  selectedKey?: string;
  preparedPrUrls?: ReadonlySet<string>;
  onSelect: (row: FactoryRow) => void;
}) {
  const columns = partitionKanbanRows(props.rows);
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

  return (
    <div className="factory-kanban-shell">
      <div className="factory-kanban-grid">
        {FACTORY_PRIMARY_KANBAN_COLUMNS.map((column) => (
          <FactoryKanbanColumnView
            key={column}
            column={column}
            rows={columns[column]}
            selectedKey={props.selectedKey}
            preparedPrUrls={props.preparedPrUrls}
            onSelect={props.onSelect}
          />
        ))}
      </div>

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
                      selected={props.selectedKey === row.key}
                      prepared={Boolean(row.pr?.url && props.preparedPrUrls?.has(normalizeFactoryPrUrl(row.pr.url) ?? row.pr.url.toLowerCase()))}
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
    </div>
  );
}

function FactoryKanbanColumnView(props: {
  column: FactoryKanbanColumn;
  rows: readonly FactoryRow[];
  selectedKey?: string;
  preparedPrUrls?: ReadonlySet<string>;
  onSelect: (row: FactoryRow) => void;
}) {
  const { column, rows } = props;
  const tone = rows.length > 0 && column === "Needs you" ? "active" : "idle";
  return (
    <section className="factory-kanban-column" aria-label={column} data-kanban-column={column}>
      <header className="factory-kanban-column__header">
        <h2>
          <span>{column}</span>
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
                onSelect={props.onSelect}
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className="factory-column-empty">{EMPTY_COLUMN_COPY[column]}</p>
      )}
    </section>
  );
}

const EMPTY_COLUMN_COPY: Record<FactoryKanbanColumn, string> = {
  "Needs you": "All clear",
  "Draft / Building": "No drafts or active builds",
  "Checks & Review": "Nothing waiting on checks or review",
  "Ready to land": "Nothing ready to land",
  "Snoozed / Intake": "No snoozed or intake items",
};

function cardReferenceBadge(row: FactoryRow): string {
  if (row.pr) return `#${row.pr.number}`;
  if (row.run?.referenceLabel) return row.run.referenceLabel;
  if (row.branch) return "Local branch";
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
  onSelect: (row: FactoryRow) => void;
}) {
  const { row, column, selected, prepared } = props;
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

  return (
    <button
      type="button"
      className="factory-card"
      data-row-key={row.key}
      data-pr-number={row.pr?.number}
      data-column={column}
      aria-expanded={selected}
      aria-controls={selected ? "factory-drawer" : undefined}
      onClick={() => props.onSelect(row)}
    >
      <strong className="factory-card-title">{row.title}</strong>{" "}

      <span className="factory-card-badges">
        <span className="factory-card-ref">{cardReferenceBadge(row)}</span>{" "}
        <span className="factory-card-pill" data-tone={status.tone}>
          {agentActive ? <span className="factory-card-live-dot" aria-hidden="true" /> : null}
          {status.label}
        </span>{" "}
        {remoteHostLabel ? (
          <span className="factory-card-pill" data-tone={remoteOffline ? "warning" : "neutral"}>
            {remoteOffline ? `${remoteHostLabel} · offline` : remoteHostLabel}
          </span>
        ) : null}
        {row.role && !status.label.startsWith(row.role) ? (
          <span className="factory-role-chip">
            <span className="factory-role-dot" aria-hidden="true" />
            {row.role}
          </span>
        ) : null}
        {prepared && !agentActive && row.pr?.lifecycle === "open" ? (
          <span className="factory-card-pill" data-tone="info">Prepared</span>
        ) : null}
      </span>{" "}

      <span className="factory-card-pipeline">
        <FactoryTrackView track={factoryTrack(row)} compact />{" "}
        <span className="factory-row-reason factory-card-reason">{row.reason}</span>
      </span>{" "}

      {hasFooterMeta ? (
        <span className="factory-card-footer">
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
    </button>
  );
}
