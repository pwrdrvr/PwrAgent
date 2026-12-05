import type { MutableRefObject } from "react";
import { CheckIcon, ClockIcon, MergeIcon } from "../../icons";
import { formatRelativeTime } from "../navigation/thread-time";
import { factoryPrSummary } from "./factory-pr-summary";
import { FactoryPrChip } from "./FactoryPrChip";
import {
  effectiveQueueRuntimeEntry,
  isTombstonePhase,
  type FactoryQueueItem,
  type FactoryQueuePartition,
  type FactoryQueueReasonKind,
  type FactoryQueueRuntimeEntry,
} from "./factory-queue-model";

type ReasonPillKind = FactoryQueueReasonKind | "ready" | "draft_ready";

const REASON_LABELS: Record<ReasonPillKind, string> = {
  cant_undo: "Can't undo",
  blocked: "Blocked",
  needs_review: "Needs review",
  draft_ready: "Draft ready",
  ready: "Ready",
};

export function FactoryReasonPill({ reason }: { reason: ReasonPillKind }) {
  return (
    <span className="factory-reason-pill" data-reason={reason}>
      {REASON_LABELS[reason]}
    </span>
  );
}

export function FactoryRepoPill({ label }: { label: string }) {
  return <span className="factory-repo-pill">{label}</span>;
}

function QueueRailRow(props: {
  item: FactoryQueueItem;
  selected: boolean;
  showRepo: boolean;
  runtime?: FactoryQueueRuntimeEntry;
  onSelect: (id: string, pointer: boolean) => void;
  rowRef: (el: HTMLButtonElement | null) => void;
}) {
  const { item, selected, showRepo, runtime, onSelect, rowRef } = props;
  const tomb = isTombstonePhase(runtime?.phase);
  const pr = item.row.pr;
  const prSummary = pr ? factoryPrSummary(pr, item.evidence) : undefined;
  const updatedAt = pr?.activity?.updatedAt ?? item.row.run?.updatedAt;
  const ageText = updatedAt ? formatRelativeTime(updatedAt) : "";
  const selectLabel = [
    showRepo ? item.projectLabel : undefined,
    pr ? `#${pr.number}` : undefined,
    item.row.title,
    tomb ? (runtime?.tombLabel ?? "Done") : item.reasonLine,
  ].filter(Boolean).join(" · ");

  return (
    <li
      className="factory-rail-row"
      data-selected={selected ? "true" : "false"}
      data-tombstone={tomb ? "true" : "false"}
      data-testid="factory-queue-row"
      data-item-id={item.id}
    >
      <button
        ref={rowRef}
        type="button"
        className="factory-rail-row__select"
        aria-pressed={selected}
        aria-label={selectLabel}
        onClick={() => onSelect(item.id, true)}
      />
      <div className="factory-rail-row__line">
        {showRepo ? <FactoryRepoPill label={item.projectLabel} /> : null}
        {pr ? (
          <span className="factory-rail-row__chip">
            <FactoryPrChip url={pr.url} number={pr.number} summary={prSummary} />
          </span>
        ) : (
          <span className="factory-spec-chip">spec</span>
        )}
        <span className="factory-rail-row__title">{item.row.title}</span>
      </div>
      <div className="factory-rail-row__line">
        {tomb ? (
          <span className="factory-rail-row__receipt">
            {runtime?.phase === "merged" ? (
              <MergeIcon size={12} />
            ) : runtime?.phase === "snoozed" ? (
              <ClockIcon size={12} />
            ) : (
              <CheckIcon size={12} />
            )}
            <span>{runtime?.tombLabel ?? "Done"}</span>
          </span>
        ) : (
          <>
            <FactoryReasonPill
              reason={item.row.pr?.draft
                ? "draft_ready"
                : item.section === "ready"
                  ? "ready"
                  : (item.reasonKind ?? "blocked")}
            />
            <span className="factory-rail-row__reason">{item.reasonLine}</span>
          </>
        )}
        {item.hostLabel ? (
          <span className="factory-rail-host" data-live={item.live ? "true" : "false"}>
            {item.hostLabel}
          </span>
        ) : null}
        {ageText ? <span className="factory-rail-row__age">{ageText}</span> : null}
      </div>
    </li>
  );
}

export interface FactoryQueueRailProps {
  partition: FactoryQueuePartition;
  showRepo: boolean;
  selectedId?: string;
  runtime: Readonly<Record<string, FactoryQueueRuntimeEntry | undefined>>;
  failedProjects?: readonly { projectKey: string; label: string; error: string }[];
  onRetryProject?: (projectKey: string) => void;
  onSelect: (id: string, pointer: boolean) => void;
  onMergeAll: () => void;
  onJumpBoard: (subView: "kanban" | "timeline") => void;
  rowRefs: MutableRefObject<Record<string, HTMLButtonElement | null>>;
}

export function FactoryQueueRail(props: FactoryQueueRailProps) {
  const {
    partition,
    showRepo,
    selectedId,
    runtime,
    failedProjects,
    onRetryProject,
    onSelect,
    onMergeAll,
    onJumpBoard,
    rowRefs,
  } = props;

  const { ready, needs, activeBackgroundCount, draftCount } = partition;
  const readyOpenCount = ready.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, runtime[item.id])?.phase)).length;
  const needsOpenCount = needs.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, runtime[item.id])?.phase)).length;
  const waitingCount = readyOpenCount + needsOpenCount;
  const isEmpty = ready.length === 0 && needs.length === 0;

  return (
    <section className="factory-rail" aria-label="Decision queue" data-testid="factory-queue-rail">
      <div className="factory-rail__scroll">
        {isEmpty ? (
          <div className="factory-rail-empty" data-testid="factory-queue-empty">
            <h3>Inbox zero</h3>
            <p>
              {activeBackgroundCount > 0
                ? `${activeBackgroundCount} ${activeBackgroundCount === 1 ? "pull request is" : "pull requests are"} building in the background. Nothing needs you.`
                : "Nothing needs your decision right now."}
            </p>
            <div className="factory-rail-empty__actions">
              <button
                type="button"
                className="button button--secondary factory-btn--sm"
                onClick={() => onJumpBoard("kanban")}
              >
                View Board
              </button>
              <button
                type="button"
                className="button button--ghost factory-btn--sm"
                onClick={() => onJumpBoard("timeline")}
              >
                Timeline
              </button>
            </div>
          </div>
        ) : null}

        {ready.length > 0 ? (
          <section aria-label="Ready to land">
            <div className="factory-rail-section__head">
              <span>Ready to land</span>
              <span className="factory-rail-section__count">{readyOpenCount}</span>
              {readyOpenCount >= 2 ? (
                <button
                  type="button"
                  className="button button--primary factory-rail-merge-all"
                  data-testid="factory-merge-all"
                  onClick={onMergeAll}
                >
                  <MergeIcon size={12} />
                  Merge all ready ({readyOpenCount})
                </button>
              ) : null}
            </div>
            <ul className="factory-rail-list">
              {ready.map((item) => (
                <QueueRailRow
                  key={item.id}
                  item={item}
                  selected={item.id === selectedId}
                  showRepo={showRepo}
                  runtime={effectiveQueueRuntimeEntry(item, runtime[item.id])}
                  onSelect={onSelect}
                  rowRef={(el) => { rowRefs.current[item.id] = el; }}
                />
              ))}
            </ul>
          </section>
        ) : null}

        {needs.length > 0 ? (
          <section aria-label="Needs you">
            <div className="factory-rail-section__head">
              <span>Needs you</span>
              <span className="factory-rail-section__count">{needsOpenCount}</span>
            </div>
            <ul className="factory-rail-list">
              {needs.map((item) => (
                <QueueRailRow
                  key={item.id}
                  item={item}
                  selected={item.id === selectedId}
                  showRepo={showRepo}
                  runtime={effectiveQueueRuntimeEntry(item, runtime[item.id])}
                  onSelect={onSelect}
                  rowRef={(el) => { rowRefs.current[item.id] = el; }}
                />
              ))}
            </ul>
          </section>
        ) : null}

        {failedProjects && failedProjects.length > 0 ? (
          <div className="factory-rail-errors" role="status">
            {failedProjects.map((entry) => (
              <div key={entry.projectKey} className="factory-rail-error-row">
                <span>{entry.label}: could not read</span>
                {onRetryProject ? (
                  <button
                    type="button"
                    className="factory-rail-error-retry"
                    onClick={() => onRetryProject(entry.projectKey)}
                  >
                    Retry
                  </button>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>

      <div className="factory-pacing" data-testid="factory-pacing">
        <strong className="factory-num">{waitingCount}</strong>
        <span>waiting on you ·</span>
        <button type="button" onClick={() => onJumpBoard("timeline")}>
          {activeBackgroundCount} active in background
        </button>
        {draftCount > 0 ? (
          <>
            <span>·</span>
            <button type="button" onClick={() => onJumpBoard("kanban")}>
              {draftCount} {draftCount === 1 ? "draft" : "drafts"}
            </button>
          </>
        ) : null}
      </div>
    </section>
  );
}
