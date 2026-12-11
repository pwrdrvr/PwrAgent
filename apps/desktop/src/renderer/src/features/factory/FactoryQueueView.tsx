import { useCallback, useRef, useState, type MutableRefObject } from "react";
import type { FactoryQueueDecision } from "@pwragent/shared/factory-proof";
import {
  formatFactoryClockTime,
  type FactoryActionReceipt,
  type FactoryProblem,
  type FactorySetupProgress,
  type FactorySetupStepId,
} from "@pwragent/shared/factory-guided-setup";
import { BranchIcon, CheckIcon, ClockIcon, MergeIcon, PlusIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { formatRelativeTime } from "../navigation/thread-time";
import { FactoryReceiptStack } from "./FactoryActionReceipt";
import { FactorySetupChecklist, FactorySetupCollapsed } from "./FactorySetupGuide";
import { FactoryProblemRow, FactoryStaleNotice } from "./FactoryStallRecovery";
import {
  resolveFactoryPrePrHostLabels,
  resolveFactoryPrePrItemHostLabel,
} from "./factory-prepr-state";
import {
  effectiveQueueRuntimeEntry,
  type groupFactoryRailNeeds,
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

const READY_REASON_LABELS: Record<NonNullable<FactoryQueueDecision["readyReason"]>, string> = {
  github_approved: "Approved",
  reviewed: "Reviewed",
  low_risk: "Low-risk",
};

export function FactoryReasonPill({
  reason,
  readyReason,
}: {
  reason: ReasonPillKind;
  readyReason?: FactoryQueueDecision["readyReason"];
}) {
  const label = reason === "ready" && readyReason
    ? READY_REASON_LABELS[readyReason]
    : REASON_LABELS[reason];
  return (
    <span className="factory-reason-pill" data-reason={reason}>
      {label}
    </span>
  );
}

export function FactoryRepoPill({ label }: { label: string }) {
  return <span className="factory-repo-pill" data-testid="factory-repo-pill">{label}</span>;
}

function QueueRailRow(props: {
  item: FactoryQueueItem;
  selected: boolean;
  showRepo: boolean;
  staleAt?: number;
  runtime?: FactoryQueueRuntimeEntry;
  onSelect: (id: string, pointer: boolean) => void;
  rowRef: (el: HTMLButtonElement | null) => void;
}) {
  const { item, selected, showRepo, staleAt, runtime, onSelect, rowRef } = props;
  const tomb = isTombstonePhase(runtime?.phase);
  const pr = item.row.pr;
  const local = item.localItem;
  const updatedAt = local?.lastActivityAt ?? pr?.activity?.updatedAt ?? item.row.run?.updatedAt;
  const ageText = updatedAt ? formatRelativeTime(updatedAt) : "";
  const botAuthor = item.author ? item.author.replace(/\[bot\]$/i, "") : "bot";
  const localHostLabel = resolveFactoryPrePrItemHostLabel(local);
  const selectLabel = [
    showRepo ? item.projectLabel : undefined,
    pr ? `#${pr.number}` : local ? (local.branch || localHostLabel || "local") : undefined,
    item.row.title,
    tomb ? (runtime?.tombLabel ?? "Done") : item.reasonLine,
  ].filter(Boolean).join(" · ");

  const localBadges = local?.badges ?? [];
  const visibleLocalBadges = localBadges.slice(0, 2);
  const hiddenLocalBadgeCount = Math.max(0, localBadges.length - visibleLocalBadges.length);
  const localStageLabel = local
    ? (local.disposition.pill || local.disposition.nextStep?.step.label || localHostLabel || "Local")
    : undefined;
  const localDiffLabel = local && (local.git.dirtyAdditions > 0 || local.git.dirtyDeletions > 0)
    ? `+${local.git.dirtyAdditions} −${local.git.dirtyDeletions}`
    : undefined;
  const ahead = local?.git.baseAheadCommitCount ?? 0;
  const behind = local?.git.baseBehindCommitCount ?? 0;
  const localCommitLabel = local && (ahead > 0 || behind > 0)
    ? [
      ahead > 0 ? `↑${ahead}` : "",
      behind > 0 ? `↓${behind}` : "",
    ].filter(Boolean).join(" ")
    : undefined;

  return (
    <li
      className="factory-rail-row"
      data-selected={selected ? "true" : "false"}
      data-tombstone={tomb ? "true" : "false"}
      data-bot={item.isBot ? "true" : "false"}
      data-local={local ? "true" : undefined}
      data-stale={staleAt !== undefined ? "true" : undefined}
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
      <div className="factory-rail-row__title-wrap">
        {showRepo ? <FactoryRepoPill label={item.projectLabel} /> : null}
        {pr ? (
          <span className="factory-rail-row__num factory-mono">#{pr.number}</span>
        ) : local ? (
          <span className="factory-rail-row__branch-mark" title={local.branch || "Detached HEAD"}>
            <BranchIcon size={12} />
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
        ) : local ? (
          <>
            <span
              className="factory-reason-pill"
              data-reason={item.section === "needs_you" ? (item.reasonKind ?? "needs_review") : "local_stage"}
              data-local="true"
            >
              {localStageLabel}
            </span>
            {visibleLocalBadges.length === 0 || local.continuation ? (
              <span className="factory-rail-row__reason">{item.reasonLine}</span>
            ) : null}
            {visibleLocalBadges.map((badge) => (
              <span
                key={`${badge.stepId}:${badge.label}`}
                className="factory-step-badge"
                data-stale={badge.stale ? "true" : "false"}
                title={badge.stale ? `${badge.label} (stale — new commits since run)` : `${badge.label} (verified at HEAD)`}
              >
                {badge.stale ? "↻" : "✓"} {badge.label}
              </span>
            ))}
            {hiddenLocalBadgeCount > 0 ? (
              <span className="factory-step-badge factory-step-badge--more">+{hiddenLocalBadgeCount}</span>
            ) : null}
            {localDiffLabel ? (
              <span className="factory-rail-row__git-stat factory-mono">{localDiffLabel}</span>
            ) : null}
            {localCommitLabel ? (
              <span className="factory-rail-row__git-stat factory-mono">{localCommitLabel}</span>
            ) : null}
          </>
        ) : (
          <>
            <FactoryReasonPill
              reason={item.row.pr?.draft
                ? "draft_ready"
                : item.section === "ready"
                  ? "ready"
                  : (item.reasonKind ?? "blocked")}
              readyReason={item.section === "ready" ? item.decision.readyReason : undefined}
            />
            <span className="factory-rail-row__reason">{item.reasonLine}</span>
          </>
        )}
        {item.isBot ? (
          <span
            className="factory-bot-pill tooltip-target"
            data-tooltip={`Opened by ${botAuthor}`}
          >
            bot
          </span>
        ) : null}
        {item.hostLabel ? (
          <span className="factory-rail-host" data-live={item.live ? "true" : "false"}>
            {item.hostLabel}
          </span>
        ) : null}
        {staleAt !== undefined ? (
          <span
            className="factory-rail-row__age factory-rail-row__stale tooltip-target"
            data-tooltip={`As of ${formatFactoryClockTime(staleAt)}`}
            data-testid="factory-row-stale-time"
          >
            <ClockIcon size={11} />
            {formatFactoryClockTime(staleAt)}
          </span>
        ) : ageText ? (
          <span className="factory-rail-row__age">{ageText}</span>
        ) : null}
      </div>
    </li>
  );
}

export interface FactoryQueueRailProps {
  partition: FactoryQueuePartition;
  showRepo: boolean;
  selectedId?: string;
  runtime: Readonly<Record<string, FactoryQueueRuntimeEntry | undefined>>;
  hideBots?: boolean;
  onToggleHideBots?: (hide: boolean) => void;
  /** Open PRs in scope that are not Factory items (browsed and imported explicitly). */
  remotePrCount?: number;
  onBrowseRemotePrs?: () => void;
  /** Sidebar repositories offered when Factory tracks nothing yet. */
  untrackedProjects?: readonly { key: string; label: string; slug?: string }[];
  trackingProjectKey?: string;
  trackingBlocked?: boolean;
  emptyLocalProjectName?: string;
  onTrackUntrackedProject?: (projectKey: string) => void;
  onAddProject?: () => void;
  needsGroups: ReturnType<typeof groupFactoryRailNeeds>;
  showQuiet: boolean;
  onToggleQuiet: () => void;
  failedProjects?: readonly { projectKey: string; label: string; error: string }[];
  onRetryProject?: (projectKey: string) => void;
  prePrReadStatus?: {
    error?: string;
    lastSuccessAt?: number;
    staleCount: number;
    busy?: boolean;
    onRetry?: () => void;
  };
  onSelect: (id: string, pointer: boolean) => void;
  onMergeAll: () => void;
  onJumpBoard: (subView: "kanban" | "timeline") => void;
  onAdoptDraft?: (item: FactoryQueueItem) => void;
  rowRefs: MutableRefObject<Record<string, HTMLButtonElement | null>>;
  /** Guided setup checklist / collapsed bar in the rail (§3). */
  setupProgress?: FactorySetupProgress;
  setupProjectName?: string;
  setupSelectedStep?: FactorySetupStepId;
  setupRemoteOwnerLabel?: string;
  setupLocalOnly?: boolean;
  onSelectSetupStep?: (stepId: FactorySetupStepId) => void;
  onDismissSetup?: () => void;
  /** Pinned action receipts at the top of the rail (§6). */
  receipts?: readonly FactoryActionReceipt[];
  selectedReceiptId?: string;
  onSelectReceipt?: (id: string) => void;
  onDismissReceipt?: (id: string) => void;
  onRetryReceipt?: (receipt: FactoryActionReceipt) => void;
  onOpenReceiptThread?: (receipt: FactoryActionReceipt) => void;
  onGoToReceiptResult?: (itemId: string, receipt: FactoryActionReceipt) => void;
  onRefreshReads?: () => void;
  /** Stuck problems feed, first section in the rail (§7). */
  problems?: readonly FactoryProblem[];
  selectedProblemKey?: string;
  onSelectProblem?: (problemKey: string) => void;
  /** Stale-row preservation state for pre-PR reads (§5.2). */
  localItemsStale?: { lastSuccessAt?: number; error?: string; retrying?: boolean };
  onRetryLocalItems?: () => void;
}

export function FactoryQueueRail(props: FactoryQueueRailProps) {
  const {
    partition,
    showRepo,
    selectedId,
    runtime,
    hideBots = false,
    onToggleHideBots,
    remotePrCount = 0,
    onBrowseRemotePrs,
    untrackedProjects,
    trackingProjectKey,
    trackingBlocked,
    emptyLocalProjectName,
    onTrackUntrackedProject,
    onAddProject,
    needsGroups: { visibleNeeds, quietNeeds, botNeedsCount },
    showQuiet,
    onToggleQuiet,
    failedProjects,
    onRetryProject,
    prePrReadStatus,
    onSelect,
    onMergeAll,
    onJumpBoard,
    onAdoptDraft,
    rowRefs,
    setupProgress,
    setupProjectName,
    setupSelectedStep,
    setupRemoteOwnerLabel,
    setupLocalOnly,
    onSelectSetupStep,
    onDismissSetup,
    receipts,
    selectedReceiptId,
    onSelectReceipt,
    onDismissReceipt,
    onRetryReceipt,
    onOpenReceiptThread,
    onGoToReceiptResult,
    onRefreshReads,
    problems,
    selectedProblemKey,
    onSelectProblem,
    localItemsStale,
    onRetryLocalItems,
  } = props;

  const [draftsOpen, setDraftsOpen] = useState(false);
  const draftsTriggerRef = useRef<HTMLButtonElement>(null);
  const draftsPopoverRef = useRef<HTMLDivElement>(null);
  const closeDrafts = useCallback(() => setDraftsOpen(false), []);

  useDismissableLayer({
    open: draftsOpen,
    surfaceRef: draftsPopoverRef,
    triggerRef: draftsTriggerRef,
    onDismiss: closeDrafts,
  });
  // `useDismissableLayer` owns Escape only. A press on the trigger is left
  // to its toggle; one anywhere else closes the popover.
  useDismissOnOutsidePointer(draftsOpen, draftsPopoverRef, closeDrafts, draftsTriggerRef);

  const { ready, needs, prePr, activeBackgroundCount, draftItems, draftCount } = partition;
  const snoozeNow = Date.now();
  const readyOpenCount = ready.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, runtime[item.id], snoozeNow)?.phase)).length;
  const needsOpenCount = visibleNeeds.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, runtime[item.id], snoozeNow)?.phase)).length;
  const prePrOpenCount = prePr.filter((item) => !isTombstonePhase(effectiveQueueRuntimeEntry(item, runtime[item.id], snoozeNow)?.phase)).length;
  const prePrHostLabels = resolveFactoryPrePrHostLabels(
    prePr
      .map((item) => item.localItem)
      .filter((item): item is NonNullable<typeof item> => Boolean(item)),
  );
  const waitingCount = readyOpenCount + needsOpenCount;
  const showTrackPrompt = Boolean(untrackedProjects && untrackedProjects.length > 0);
  const isEmpty = ready.length === 0 && visibleNeeds.length === 0 && quietNeeds.length === 0 && botNeedsCount === 0 && prePr.length === 0;
  const setupIncomplete = Boolean(setupProgress && setupProgress.doneCount < setupProgress.steps.length);
  const setupComplete = Boolean(setupProgress && setupProgress.doneCount >= setupProgress.steps.length);

  return (
    <section className="factory-rail" aria-label="Decision queue" data-testid="factory-queue-rail">
      <div className="factory-rail__scroll">
        {prePrReadStatus?.error ? (
          <div
            className="factory-prepr-error"
            role="alert"
            data-testid="factory-prepr-read-error"
          >
            <div className="factory-prepr-error__body">
              <strong className="factory-prepr-error__title">
                Couldn&apos;t refresh pre-PR work
              </strong>
              <p className="factory-prepr-error__detail">
                {prePrReadStatus.staleCount > 0 && prePrReadStatus.lastSuccessAt !== undefined
                  ? `Showing ${prePrReadStatus.staleCount} cached ${prePrReadStatus.staleCount === 1 ? "row" : "rows"} from ${formatRelativeTime(prePrReadStatus.lastSuccessAt)}. `
                  : prePrReadStatus.lastSuccessAt !== undefined
                    ? `Last read ${formatRelativeTime(prePrReadStatus.lastSuccessAt)}. `
                    : "Pre-PR work may be missing until this read succeeds. "}
                {prePrReadStatus.error}
              </p>
            </div>
            {prePrReadStatus.onRetry ? (
              <button
                type="button"
                className="button button--secondary factory-btn--sm"
                disabled={prePrReadStatus.busy}
                onClick={prePrReadStatus.onRetry}
              >
                {prePrReadStatus.busy ? "Retrying…" : "Retry"}
              </button>
            ) : null}
          </div>
        ) : null}

        {receipts && receipts.length > 0 && onSelectReceipt && onDismissReceipt ? (
          <FactoryReceiptStack
            receipts={receipts}
            selectedReceiptId={selectedReceiptId}
            onSelect={onSelectReceipt}
            onDismiss={onDismissReceipt}
            onRetry={onRetryReceipt}
            onOpenThread={onOpenReceiptThread}
            onGoToResult={onGoToReceiptResult}
            onRefresh={onRefreshReads}
          />
        ) : null}

        {setupIncomplete && !isEmpty && setupProgress && !setupProgress.dismissedAt && onSelectSetupStep && onDismissSetup ? (
          <FactorySetupCollapsed
            progress={setupProgress}
            onReview={onSelectSetupStep}
            onDismiss={onDismissSetup}
          />
        ) : null}

        {problems && problems.length > 0 && onSelectProblem ? (
          <section
            className="factory-rail-section"
            data-kind="stuck"
            aria-label="Stuck"
            data-testid="factory-stuck-section"
          >
            <div className="factory-rail-section__head">
              <span>Stuck</span>
              <span className="factory-rail-section__count">{problems.length}</span>
            </div>
            <div>
              {problems.map((problem) => (
                <FactoryProblemRow
                  key={problem.key}
                  problem={problem}
                  selected={problem.key === selectedProblemKey}
                  onSelect={onSelectProblem}
                />
              ))}
            </div>
          </section>
        ) : null}

        {isEmpty ? (
          setupIncomplete && !showTrackPrompt && setupProgress && setupProjectName && onSelectSetupStep ? (
            <FactorySetupChecklist
              progress={setupProgress}
              projectName={setupProjectName}
              selectedStep={setupSelectedStep ?? (setupProgress.steps.find((s) => s.state !== "done")?.id ?? "track")}
              remoteOwnerLabel={setupRemoteOwnerLabel}
              localOnly={setupLocalOnly}
              onSelectStep={onSelectSetupStep}
            />
          ) : setupComplete && !showTrackPrompt && !emptyLocalProjectName ? (
            <div className="factory-rail-empty" data-testid="factory-queue-watching">
              <h3>Nothing waiting on you</h3>
              <p>
                {activeBackgroundCount > 0
                  ? `${activeBackgroundCount} ${activeBackgroundCount === 1 ? "pull request is" : "pull requests are"} building in the background.`
                  : "Pull requests that need your decision land here."}
              </p>
            </div>
          ) : (
            <div className="factory-rail-empty" data-testid="factory-queue-empty">
              {showTrackPrompt ? (
                <>
                  <h3>Track a repository to start</h3>
                  <p>Factory can track any Git checkout. Local work lands on this Mac. GitHub projects can also use pull requests.</p>
                  <ul className="factory-rail-track-list" data-testid="factory-track-list">
                    {untrackedProjects!.slice(0, 6).map((repo) => {
                      const busy = trackingProjectKey === repo.key;
                      return (
                        <li key={repo.key} className="factory-rail-track-row">
                          <span className="factory-rail-track-row__name">{repo.label}</span>
                          {repo.slug ? <span className="factory-rail-track-row__slug factory-mono">{repo.slug}</span> : null}
                          <button
                            type="button"
                            className={`button button--${untrackedProjects!.length === 1 ? "primary" : "secondary"} factory-btn--sm`}
                            aria-label={`Track this project, ${repo.label}`}
                            aria-disabled={trackingBlocked || trackingProjectKey !== undefined ? "true" : undefined}
                            onClick={() => {
                              if (!trackingBlocked && trackingProjectKey === undefined) onTrackUntrackedProject?.(repo.key);
                            }}
                          >
                            {busy ? "Tracking…" : "Track this project"}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              ) : untrackedProjects && onAddProject ? (
                <>
                  <h3>Track a repository to start</h3>
                  <p>Add a local Git checkout to use with Factory.</p>
                  <button type="button" className="button button--primary" onClick={onAddProject}>
                    <PlusIcon size={12} /> Add a Git checkout
                  </button>
                </>
              ) : (
                <>
                  <h3>{emptyLocalProjectName ? `${emptyLocalProjectName} has no local work yet` : "Inbox zero"}</h3>
                  <p>
                    {emptyLocalProjectName
                      ? "Add a To-do in a project thread, or connect a tracker in Setup."
                      : activeBackgroundCount > 0
                      ? `${activeBackgroundCount} ${activeBackgroundCount === 1 ? "pull request is" : "pull requests are"} building in the background. Nothing needs you.`
                      : "Nothing needs your decision right now."}
                  </p>
                  {!emptyLocalProjectName ? <div className="factory-rail-empty__actions">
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
                  </div> : null}
                </>
              )}
            </div>
          )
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
                  runtime={effectiveQueueRuntimeEntry(item, runtime[item.id], snoozeNow)}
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
              {botNeedsCount > 0 && onToggleHideBots ? (
                <label className="factory-rail-bot-filter" data-testid="factory-hide-bots">
                  <input
                    type="checkbox"
                    checked={hideBots}
                    onChange={(event) => onToggleHideBots(event.target.checked)}
                  />
                  <span>Hide bots ({botNeedsCount})</span>
                </label>
              ) : null}
            </div>
            {visibleNeeds.length > 0 ? (
              <ul className="factory-rail-list">
                {visibleNeeds.map((item) => (
                  <QueueRailRow
                    key={item.id}
                    item={item}
                    selected={item.id === selectedId}
                    showRepo={showRepo}
                    runtime={effectiveQueueRuntimeEntry(item, runtime[item.id], snoozeNow)}
                    onSelect={onSelect}
                    rowRef={(el) => { rowRefs.current[item.id] = el; }}
                  />
                ))}
              </ul>
            ) : hideBots && botNeedsCount > 0 ? (
              <div className="factory-rail-note">
                Only bot pull requests are waiting ({botNeedsCount} hidden).
              </div>
            ) : null}
            {quietNeeds.length > 0 ? (
              <>
                <button
                  type="button"
                  className="factory-quiet-toggle"
                  data-testid="factory-quiet-toggle"
                  aria-expanded={showQuiet}
                  onClick={onToggleQuiet}
                >
                  {showQuiet ? "▾" : "▸"} Quiet 10d+ · {quietNeeds.length} with no activity
                </button>
                {showQuiet ? (
                  <ul className="factory-rail-list">
                    {quietNeeds.map((item) => (
                      <QueueRailRow
                        key={item.id}
                        item={item}
                        selected={item.id === selectedId}
                        showRepo={showRepo}
                        runtime={effectiveQueueRuntimeEntry(item, runtime[item.id], snoozeNow)}
                        onSelect={onSelect}
                        rowRef={(el) => { rowRefs.current[item.id] = el; }}
                      />
                    ))}
                  </ul>
                ) : null}
              </>
            ) : null}
          </section>
        ) : null}

        {prePr.length > 0 ? (
          <section aria-label={prePrHostLabels.queueSectionLabel} data-testid="factory-prepr-section">
            <div className="factory-rail-section__head">
              <span>{prePrHostLabels.queueSectionLabel}</span>
              <span className="factory-rail-section__count">{prePrOpenCount}</span>
            </div>
            {localItemsStale && onRetryLocalItems ? (
              <FactoryStaleNotice
                sourceLabel="Pre-PR work"
                lastSuccessAt={localItemsStale.lastSuccessAt}
                error={localItemsStale.error}
                retrying={localItemsStale.retrying}
                onRetry={onRetryLocalItems}
              />
            ) : null}
            <ul className="factory-rail-list">
              {prePr.map((item) => (
                <QueueRailRow
                  key={item.id}
                  item={item}
                  selected={item.id === selectedId}
                  showRepo={showRepo}
                  staleAt={localItemsStale?.lastSuccessAt}
                  runtime={effectiveQueueRuntimeEntry(item, runtime[item.id], snoozeNow)}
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

      {remotePrCount > 0 && onBrowseRemotePrs ? (
        <button
          type="button"
          className="factory-rail-remote"
          data-testid="factory-remote-prs-open"
          onClick={onBrowseRemotePrs}
        >
          <span className="factory-num">{remotePrCount}</span>
          <span>{remotePrCount === 1 ? "open PR isn't in Factory" : "open PRs aren't in Factory"}</span>
          <span className="factory-rail-remote__action">Browse…</span>
        </button>
      ) : onBrowseRemotePrs ? (
        <button
          type="button"
          className="factory-rail-remote"
          data-testid="factory-remote-prs-open"
          onClick={onBrowseRemotePrs}
        >
          <span>Find a pull request to import</span>
          <span className="factory-rail-remote__action">Browse…</span>
        </button>
      ) : null}

      <div className="factory-pacing" data-testid="factory-pacing">
        <strong className="factory-num">{waitingCount}</strong>
        <span>waiting on you ·</span>
        {prePrOpenCount > 0 ? (
          <>
            <button type="button" onClick={() => onJumpBoard("kanban")}>
              {prePrOpenCount} {prePrHostLabels.pacingLabel}
            </button>
            <span>·</span>
          </>
        ) : null}
        <button type="button" onClick={() => onJumpBoard("timeline")}>
          {activeBackgroundCount} {prePrOpenCount > 0 ? "in background" : "active in background"}
        </button>
        {draftCount > 0 ? (
          <>
            <span>·</span>
            <button
              ref={draftsTriggerRef}
              type="button"
              data-testid="factory-drafts"
              aria-haspopup="dialog"
              aria-expanded={draftsOpen}
              onClick={() => setDraftsOpen((open) => !open)}
            >
              Drafts ({draftCount})
            </button>
          </>
        ) : null}
      </div>

      {draftsOpen && draftItems.length > 0 ? (
        <div
          ref={draftsPopoverRef}
          className="factory-drafts-pop"
          role="dialog"
          aria-label="Draft pull requests"
          data-testid="factory-drafts-popover"
        >
          <div className="factory-drafts-pop__head">
            <span>Drafts with no active thread</span>
            <span className="factory-num">{draftItems.length}</span>
          </div>
          <ul className="factory-drafts-pop__list">
            {draftItems.map((draft) => {
              const pr = draft.row.pr;
              const age = draft.sortTimestamp ? formatRelativeTime(draft.sortTimestamp) : undefined;
              return (
                <li key={draft.id} className="factory-drafts-pop__row">
                  <div className="factory-drafts-pop__main">
                    <div className="factory-drafts-pop__title">
                      {pr ? <span className="factory-mono factory-drafts-pop__num">#{pr.number}</span> : null}
                      <span>{draft.row.title}</span>
                    </div>
                    <div className="factory-drafts-pop__meta">
                      Draft · {draft.hasOwningThread ? "thread idle" : "no thread"}
                      {age ? ` · last push ${age}` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="button button--secondary factory-btn--sm"
                    onClick={() => {
                      setDraftsOpen(false);
                      if (onAdoptDraft) onAdoptDraft(draft);
                      else onJumpBoard("kanban");
                    }}
                  >
                    Adopt
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="factory-drafts-pop__foot">
            A draft enters Needs you only when its thread finished in the last 48h.
          </div>
        </div>
      ) : null}
    </section>
  );
}
