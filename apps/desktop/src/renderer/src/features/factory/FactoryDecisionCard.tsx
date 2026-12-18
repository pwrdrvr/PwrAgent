import { Fragment, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  BanIcon,
  CheckIcon,
  ChevronDownIcon,
  MergeIcon,
  PauseIcon,
  RefreshIcon,
} from "../../icons";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { FactoryActionBarSlot } from "./FactoryActionBar";
import { FactoryScanner } from "./FactoryPrimitives";
import type { FactoryPrActionKind, FactoryPrNextAction } from "./factory-pr-next-action";
import type { FactoryQueueItem, FactoryQueueRuntimeEntry } from "./factory-queue-model";

const MERGE_METHODS: readonly { value: "squash" | "merge" | "rebase"; label: string; verb: string }[] = [
  { value: "squash", label: "Squash", verb: "Squash-merges" },
  { value: "merge", label: "Merge", verb: "Merges" },
  { value: "rebase", label: "Rebase", verb: "Rebases" },
];

export interface FactoryDecisionCardProps {
  item: FactoryQueueItem;
  runtime?: FactoryQueueRuntimeEntry;
  nextAction?: FactoryPrNextAction;
  ownerThreadTitle?: string;
  ownerThreadRef?: string;
  ownerThreadOffline?: boolean;
  ownerHostLabel?: string;
  canApproveSpec: boolean;
  canApproveCommit: boolean;
  canMerge: boolean;
  canMarkReady: boolean;
  autopilotBusy?: boolean;
  prepBusy?: boolean;
  feedbackOpen: boolean;
  feedbackText: string;
  onFeedbackOpenChange: (open: boolean) => void;
  onFeedbackTextChange: (text: string) => void;
  onSendFeedback?: () => void;
  onAckChange: (checked: boolean) => void;
  onMethodChange: (method: "squash" | "merge" | "rebase") => void;
  onMerge: () => void;
  onMarkReady: () => void;
  onDispatchNext: (action: FactoryPrActionKind) => void;
  onApproveSpec?: () => void;
  onApproveCommit?: () => void;
  onTakeOverRun?: () => void;
  onPauseRun?: () => void;
  onResumeRun?: () => void;
  onSnooze: () => void;
  onUnsnooze?: () => void;
  onOpenThread?: () => void;
  onOpenRevertThread?: (threadRef: string) => void;
  onRecheck: () => void;
  onNextItem?: () => void;
  onRevertBrief?: () => void;
  onClosePr?: () => void;
  closePrBusy?: boolean;
  autopilotOff?: boolean;
  onSetupSemiAuto?: () => void;
}

function EffectStrip({ id, parts }: { id?: string; parts: readonly ReactNode[] }) {
  return (
    <div id={id} className="factory-decision-v3__effect" data-testid="factory-decision-effect">
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 ? <>{" "}<span className="factory-decision-v3__sep" aria-hidden="true">·</span>{" "}</> : null}
          <span>{part}</span>
        </Fragment>
      ))}
    </div>
  );
}

export function FactoryDecisionCard(props: FactoryDecisionCardProps) {
  const {
    item,
    runtime,
    nextAction,
    ownerThreadTitle,
    ownerThreadRef,
    ownerThreadOffline,
    ownerHostLabel,
    canApproveSpec,
    canApproveCommit,
    canMerge,
    canMarkReady,
    autopilotBusy,
    prepBusy,
    feedbackOpen,
    feedbackText,
    onFeedbackOpenChange,
    onFeedbackTextChange,
    onSendFeedback,
    onAckChange,
    onMethodChange,
    onMerge,
    onMarkReady,
    onDispatchNext,
    onApproveSpec,
    onApproveCommit,
    onTakeOverRun,
    onPauseRun,
    onResumeRun,
    onSnooze,
    onUnsnooze,
    onOpenThread,
    onOpenRevertThread,
    onRecheck,
    onNextItem,
    onRevertBrief,
    onClosePr,
    closePrBusy,
    autopilotOff,
    onSetupSemiAuto,
  } = props;

  const [methodMenuOpen, setMethodMenuOpen] = useState(false);
  const [methodMenuAlignEnd, setMethodMenuAlignEnd] = useState(false);
  const [methodMenuAbove, setMethodMenuAbove] = useState(false);
  const methodTriggerRef = useRef<HTMLButtonElement>(null);
  const methodMenuRef = useRef<HTMLDivElement>(null);

  const closeMethodMenu = useCallback(() => setMethodMenuOpen(false), []);

  useLayoutEffect(() => {
    if (!methodMenuOpen) {
      setMethodMenuAlignEnd(false);
      setMethodMenuAbove(false);
      return;
    }
    const triggerEl = methodTriggerRef.current;
    const menuEl = methodMenuRef.current;
    if (!triggerEl || !menuEl) return;
    const triggerRect = triggerEl.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    let clipLeft = 0;
    let clipRight = window.innerWidth;
    let clipTop = 0;
    let clipBottom = window.innerHeight;
    for (let anc = triggerEl.parentElement; anc && anc !== document.documentElement; anc = anc.parentElement) {
      const style = getComputedStyle(anc);
      const clipsX = style.overflowX === "auto" || style.overflowX === "scroll" || style.overflowX === "hidden" || style.overflowX === "clip";
      const clipsY = style.overflowY === "auto" || style.overflowY === "scroll" || style.overflowY === "hidden" || style.overflowY === "clip";
      if (clipsX || clipsY) {
        const rect = anc.getBoundingClientRect();
        if (clipsX) {
          const innerLeft = rect.left + anc.clientLeft;
          const innerRight = anc.clientWidth > 0 ? innerLeft + anc.clientWidth : rect.right;
          clipLeft = Math.max(clipLeft, innerLeft);
          clipRight = Math.min(clipRight, innerRight);
        }
        if (clipsY) {
          const innerTop = rect.top + anc.clientTop;
          const innerBottom = anc.clientHeight > 0 ? innerTop + anc.clientHeight : rect.bottom;
          clipTop = Math.max(clipTop, innerTop);
          clipBottom = Math.min(clipBottom, innerBottom);
        }
      }
      if (style.position === "fixed") break;
    }
    const spaceRight = clipRight - triggerRect.left;
    const spaceLeft = triggerRect.right - clipLeft;
    setMethodMenuAlignEnd(spaceRight < menuRect.width + 4 && spaceLeft > spaceRight);
    const spaceBelow = clipBottom - triggerRect.bottom - 4;
    const spaceAbove = triggerRect.top - clipTop - 4;
    setMethodMenuAbove(spaceBelow < menuRect.height + 4 && spaceAbove > spaceBelow);
  }, [methodMenuOpen]);

  useMenuNavigation({
    open: methodMenuOpen,
    menuRef: methodMenuRef,
    triggerRef: methodTriggerRef,
    onClose: closeMethodMenu,
  });
  // `useMenuNavigation` owns the keyboard only. A press on the trigger is
  // left to its toggle; one anywhere else closes the menu.
  useDismissOnOutsidePointer(methodMenuOpen, methodMenuRef, closeMethodMenu, methodTriggerRef);

  const phase = runtime?.phase ?? "idle";
  const pr = item.row.pr;
  const run = item.row.run;
  const headShort = item.headOid ? item.headOid.slice(0, 7) : undefined;
  const oidNode = headShort ? <span className="factory-mono">{headShort}</span> : null;
  const method = runtime?.method ?? "squash";
  const methodMeta = MERGE_METHODS.find((m) => m.value === method) ?? MERGE_METHODS[0]!;
  const hostText = ownerHostLabel ?? item.hostLabel ?? "this machine";
  const threadText = ownerThreadTitle ? `“${ownerThreadTitle}”` : "the owning thread";

  const openThreadDisabled = Boolean(ownerThreadOffline) || !onOpenThread;
  const openThreadTooltip = ownerThreadOffline ? `${hostText} is offline` : undefined;

  const openThreadButton = ownerThreadRef ? (
    <button
      type="button"
      className={openThreadDisabled ? "button button--ghost factory-btn--sm tooltip-target" : "button button--ghost factory-btn--sm"}
      disabled={openThreadDisabled}
      data-tooltip={openThreadTooltip}
      onClick={openThreadDisabled ? undefined : onOpenThread}
    >
      Open thread <span className="factory-kbd" aria-hidden="true">O</span>
    </button>
  ) : null;

  const closePrButton = item.isBot && item.section !== "ready" && pr?.lifecycle === "open" && onClosePr ? (
    <button
      type="button"
      className="button button--ghost factory-btn--sm"
      disabled={closePrBusy}
      onClick={onClosePr}
    >
      {closePrBusy ? "Closing…" : "Close PR"}
    </button>
  ) : null;

  const autopilotOffHint = autopilotOff && onSetupSemiAuto && item.section !== "ready" && pr?.lifecycle === "open" ? (
    <div className="factory-decision-v3__autopilot-hint">
      <span>Autopilot is off for {item.projectLabel}.</span>
      <button
        type="button"
        className="button button--ghost factory-btn--sm"
        onClick={onSetupSemiAuto}
      >
        Set up Semi-auto
      </button>
    </div>
  ) : null;

  const showAutopilotSecondary = Boolean(
    run && run.policy.autopilot.mode !== "off"
    && (run.status === "waiting" || run.status === "active" || run.status === "paused"),
  );

  const renderSecondaryRow = (includeAutopilotControls: boolean) => (
    <div className="factory-decision-v3__secondary">
      {onSendFeedback ? (
        <button
          type="button"
          className="button button--ghost factory-btn--sm"
          onClick={() => onFeedbackOpenChange(!feedbackOpen)}
        >
          Give feedback <span className="factory-kbd" aria-hidden="true">F</span>
        </button>
      ) : null}
      {pr?.lifecycle === "open" ? (
        <button
          type="button"
          className="button button--ghost factory-btn--sm"
          onClick={onSnooze}
        >
          Snooze <span className="factory-kbd" aria-hidden="true">S</span>
        </button>
      ) : null}
      {openThreadButton}
      {closePrButton}
      {includeAutopilotControls && showAutopilotSecondary && run?.status !== "paused" && onPauseRun ? (
        <button
          type="button"
          className="button button--ghost factory-btn--sm"
          disabled={autopilotBusy}
          onClick={onPauseRun}
        >
          Pause
        </button>
      ) : null}
      {includeAutopilotControls && showAutopilotSecondary && onTakeOverRun ? (
        <button
          type="button"
          className="button button--ghost factory-btn--sm"
          disabled={autopilotBusy}
          onClick={onTakeOverRun}
        >
          Take over
        </button>
      ) : null}
    </div>
  );
  const secondaryRow = renderSecondaryRow(true);

  const feedbackComposer = feedbackOpen && onSendFeedback ? (
    <div className="factory-decision-v3__feedback">
      <label className="factory-sr" htmlFor={`factory-feedback-${item.id}`}>
        Feedback for {pr ? `#${pr.number}` : item.row.title}
      </label>
      <textarea
        id={`factory-feedback-${item.id}`}
        className="factory-textarea"
        placeholder="Tell the owning thread what should change before landing"
        value={feedbackText}
        onChange={(event) => onFeedbackTextChange(event.target.value)}
      />
      <div className="factory-decision-v3__feedback-actions">
        <button
          type="button"
          className="button button--secondary factory-btn--sm"
          disabled={!feedbackText.trim() || prepBusy}
          onClick={onSendFeedback}
        >
          {prepBusy ? "Sending…" : "Send feedback"}
        </button>
        <button
          type="button"
          className="button button--ghost factory-btn--sm"
          onClick={() => onFeedbackOpenChange(false)}
        >
          Cancel
        </button>
      </div>
    </div>
  ) : null;

  // 1. Landed / Merged result
  if (phase === "merged" || pr?.lifecycle === "merged") {
    const mergeSha = runtime?.mergeCommitSha?.slice(0, 7) ?? item.evidence?.mergeCommitOid?.slice(0, 7);
    const revertThreadRef = runtime?.revertThreadRef;
    return (
      <section className="factory-decision-v3" data-kind="done" aria-label="Decision" aria-live="polite" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Landed</div>
        <div className="factory-decision-v3__result" data-tone="ok">
          <CheckIcon size={14} />
          <span>
            Merged into {item.baseRef}
            {mergeSha ? <> as <span className="factory-mono">{mergeSha}</span></> : null}
          </span>
        </div>
        {revertThreadRef ? (
          <div className="factory-decision-v3__effect" data-testid="factory-revert-receipt">
            Revert PR thread started · stops at Human Review
          </div>
        ) : null}
        <div className="factory-decision-v3__secondary">
          {onNextItem ? (
            <button type="button" className="button button--ghost factory-btn--sm" onClick={onNextItem}>
              Next item <span className="factory-kbd" aria-hidden="true">J</span>
            </button>
          ) : null}
          {revertThreadRef && onOpenRevertThread ? (
            <button
              type="button"
              className="button button--secondary factory-btn--sm"
              data-testid="factory-open-revert-thread"
              onClick={() => onOpenRevertThread(revertThreadRef)}
            >
              Open revert thread
            </button>
          ) : onRevertBrief ? (
            <button
              type="button"
              className="button button--ghost factory-btn--sm"
              data-testid="factory-revert-pr-trigger"
              onClick={onRevertBrief}
            >
              Revert PR
            </button>
          ) : null}
        </div>
      </section>
    );
  }

  // 1b. Persisted Snooze result
  if (phase === "snoozed") {
    const snoozedHeadShort = runtime?.snoozedHeadOid?.slice(0, 7) ?? headShort;
    return (
      <section className="factory-decision-v3" data-kind="snoozed" aria-label="Decision" aria-live="polite" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Snoozed</div>
        <EffectStrip
          parts={[
            snoozedHeadShort
              ? <>Snoozed on <span className="factory-mono">{snoozedHeadShort}</span> · wakes automatically if head changes</>
              : "Snoozed · wakes automatically if head changes",
            "Persists across restarts",
          ]}
        />
        <div className="factory-decision-v3__secondary">
          {onUnsnooze ? (
            <button
              type="button"
              className="button button--secondary factory-btn--sm"
              data-testid="factory-decision-unsnooze"
              onClick={onUnsnooze}
            >
              Unsnooze
            </button>
          ) : null}
          {onNextItem ? (
            <button type="button" className="button button--ghost factory-btn--sm" onClick={onNextItem}>
              Next item <span className="factory-kbd" aria-hidden="true">J</span>
            </button>
          ) : null}
          {openThreadButton}
        </div>
      </section>
    );
  }

  // 2. Refused / Failed merge result
  if (phase === "failed") {
    return (
      <section className="factory-decision-v3" data-kind="failed" aria-label="Decision" aria-live="polite" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Not merged</div>
        <div className="factory-decision-v3__result" data-tone="bad" role="alert">
          <BanIcon size={14} />
          <span>{runtime?.error ?? "Merge refused. Nothing was merged."}</span>
        </div>
        <EffectStrip
          parts={[
            "Nothing was merged",
            runtime?.currentHeadOid
              ? <>Live head is <span className="factory-mono">{runtime.currentHeadOid.slice(0, 7)}</span> · review and checks must cover it first</>
              : "Review and checks must cover the current head first",
          ]}
        />
        <div className="factory-decision-v3__secondary">
          <button type="button" className="button button--secondary factory-btn--sm" onClick={onRecheck}>
            <RefreshIcon size={13} />
            Re-check evidence
          </button>
          {openThreadButton}
        </div>
      </section>
    );
  }

  // 3. Queued in GitHub merge queue
  if (phase === "queued" || (nextAction?.type === "status" && nextAction.status === "in_merge_queue")) {
    return (
      <section className="factory-decision-v3" data-kind="merge_queue" aria-label="Decision" aria-live="polite" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Queued in merge queue</div>
        <div className="factory-decision-v3__live">
          <FactoryScanner />
          <span>{runtime?.liveLabel || `GitHub is testing the merge group against ${item.baseRef}`}</span>
        </div>
        <EffectStrip parts={[`GitHub tests the merge group against ${item.baseRef} before landing`]} />
        <div className="factory-decision-v3__secondary">
          {onNextItem ? (
            <button type="button" className="button button--ghost factory-btn--sm" onClick={onNextItem}>
              Next item <span className="factory-kbd" aria-hidden="true">J</span>
            </button>
          ) : null}
          {openThreadButton}
        </div>
      </section>
    );
  }

  // 4. Autopilot active / taken over / paused run controls (or waiting run in background)
  if (
    run
    && run.policy.autopilot.mode !== "off"
    && (
      run.status === "active"
      || run.status === "paused"
      || run.status === "taken_over"
      || (run.status === "waiting" && item.section === "background")
      || phase === "taken"
      || phase === "paused"
    )
  ) {
    const owned = phase === "taken" || run.status === "taken_over";
    const paused = !owned && (phase === "paused" || run.status === "paused");
    return (
      <section className="factory-decision-v3" data-kind="autopilot" aria-label="Decision" aria-live="polite" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Autopilot run · {hostText}</div>
        {owned ? (
          <div className="factory-decision-v3__owner">
            <strong>You own this workspace until you hand it back.</strong> Autopilot stopped after its current command.
          </div>
        ) : paused ? (
          <div className="factory-decision-v3__owner">
            <strong>Paused.</strong> Autopilot keeps the workspace and continues when you resume.
          </div>
        ) : (
          <div className="factory-decision-v3__live">
            <FactoryScanner />
            <span>{item.reasonLine || `Autopilot is working on ${hostText}…`}</span>
          </div>
        )}
        <FactoryActionBarSlot>
          <div className="factory-decision-v3__row">
            {owned && onResumeRun ? (
              <button type="button" className="button button--secondary factory-btn--lg" disabled={autopilotBusy} onClick={onResumeRun}>
                Hand back to Autopilot
              </button>
            ) : paused && onResumeRun ? (
              <button type="button" className="button button--secondary factory-btn--lg" disabled={autopilotBusy} onClick={onResumeRun}>
                Resume
              </button>
            ) : (
              <>
                {onTakeOverRun ? (
                  <button
                    type="button"
                    className="button button--primary factory-btn--lg"
                    data-testid="factory-decision-primary"
                    disabled={autopilotBusy}
                    onClick={onTakeOverRun}
                  >
                    Take over
                  </button>
                ) : null}
                {onPauseRun ? (
                  <button
                    type="button"
                    className="button button--secondary factory-btn--lg"
                    disabled={autopilotBusy}
                    onClick={onPauseRun}
                  >
                    <PauseIcon size={13} />
                    Pause
                  </button>
                ) : null}
              </>
            )}
          </div>
        </FactoryActionBarSlot>
        {!owned && !paused ? (
          <EffectStrip
            parts={[
              "Take over: you own the workspace, the agent stops cleanly",
              "Pause: agent keeps it and waits",
            ]}
          />
        ) : null}
        {renderSecondaryRow(false)}
      </section>
    );
  }

  // 5. Live / already sent for this head (never re-offer CTA!)
  const isLiveStatus = nextAction?.type === "status"
    && (nextAction.status === "turn_running" || nextAction.status === "review_running" || nextAction.status === "sent");
  if (phase === "sent" || phase === "marked_ready" || phase === "approved" || isLiveStatus) {
    const label = runtime?.liveLabel
      ?? (nextAction?.type === "status" ? nextAction.label : item.reasonLine);
    return (
      <section className="factory-decision-v3" data-kind="live" aria-label="Decision" aria-live="polite" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">In progress · nothing to decide</div>
        <div className="factory-decision-v3__live">
          <FactoryScanner />
          <span>{label}</span>
        </div>
        <EffectStrip
          parts={[
            oidNode ? <>Pinned to {oidNode}</> : "Pinned to current head",
            "Returns here when it needs you",
          ]}
        />
        {secondaryRow}
      </section>
    );
  }

  // 6. Spec / Commit approval
  if (canApproveSpec && onApproveSpec) {
    return (
      <section className="factory-decision-v3" data-kind="spec" aria-label="Decision" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Spec approval · agent waiting</div>
        <FactoryActionBarSlot>
          <div className="factory-decision-v3__row">
            <button
              type="button"
              className="button button--primary factory-btn--lg"
              data-testid="factory-decision-primary"
              disabled={autopilotBusy}
              onClick={onApproveSpec}
            >
              Approve spec <span className="factory-kbd" aria-hidden="true">⏎</span>
            </button>
          </div>
        </FactoryActionBarSlot>
        <EffectStrip
          parts={[
            <>{threadText} on {hostText} starts implementing</>,
            "New worktree",
            "Stops at Human Review",
          ]}
        />
        {secondaryRow}
        {feedbackComposer}
      </section>
    );
  }

  if (canApproveCommit && onApproveCommit && run?.seats) {
    return (
      <section className="factory-decision-v3" data-kind="cant_undo" aria-label="Decision" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Commit approval · human seat required</div>
        <FactoryActionBarSlot>
          <div className="factory-decision-v3__row">
            <button
              type="button"
              className="button button--primary factory-btn--lg"
              data-testid="factory-decision-primary"
              disabled={autopilotBusy}
              onClick={onApproveCommit}
            >
              Approve commit <span className="factory-mono">{run.seats.commitOid.slice(0, 7)}</span>{" "}
              <span className="factory-kbd" aria-hidden="true">⏎</span>
            </button>
          </div>
        </FactoryActionBarSlot>
        <EffectStrip
          parts={[
            <>Records operator approval for <span className="factory-mono">{run.seats.commitOid.slice(0, 7)}</span></>,
            "Does not merge automatically",
          ]}
        />
        {secondaryRow}
        {feedbackComposer}
      </section>
    );
  }

  // 7. Direct Merge (Ready to land OR Can't-undo with all other landing gates passed + ack gate)
  const isReadyOrAckableMerge = Boolean(
    pr && item.canDirectMerge && canMerge,
  );

  if (isReadyOrAckableMerge && pr) {
    const isCantUndo = item.requiresAck;
    const acked = Boolean(runtime?.ack);
    const merging = phase === "merging";
    const armed = phase === "armed";
    const disabled = merging || (isCantUndo && !acked);
    const ackFile = item.ackFiles[0] ?? "the sensitive paths";
    const primaryLabel = merging
      ? <>Merging {oidNode}…</>
      : armed
        ? <>Press M again to merge {oidNode}</>
        : <>{methodMeta.label} merge #{pr.number} into {item.baseRef}</>;

    return (
      <section
        className="factory-decision-v3"
        data-kind={isCantUndo ? "cant_undo" : "ready"}
        aria-label="Decision"
        data-testid="factory-decision-card"
      >
        <div className="factory-decision-v3__eyebrow">
          {!isCantUndo
            ? "Ready to land"
            : item.reasonKind === "cant_undo"
              ? "Can't undo · read before merging"
              : "Sign-off required · read before merging"}
        </div>

        {isCantUndo ? (
          <label className="factory-decision-v3__ack">
            <input
              type="checkbox"
              checked={acked}
              disabled={merging}
              onChange={(event) => onAckChange(event.target.checked)}
            />
            <span>
              I read <span className="factory-mono">{ackFile}</span> and accept that reverting may require a follow-up.
            </span>
          </label>
        ) : null}

        <FactoryActionBarSlot>
          <div className="factory-decision-v3__row">
            <button
              type="button"
              className="button button--primary factory-btn--lg"
              data-testid="factory-decision-primary"
              disabled={disabled}
              onClick={onMerge}
            >
              <MergeIcon size={14} />
              {primaryLabel}
              {!merging ? <span className="factory-kbd" aria-hidden="true">M</span> : null}
            </button>

            <div className="factory-method-wrap">
              <button
                ref={methodTriggerRef}
                type="button"
                className="factory-method-toggle"
                aria-haspopup="menu"
                aria-expanded={methodMenuOpen}
                disabled={merging}
                onClick={() => setMethodMenuOpen((open) => !open)}
              >
                {methodMeta.label}
                <ChevronDownIcon size={12} />
              </button>
              {methodMenuOpen ? (
                <div
                  ref={methodMenuRef}
                  className="factory-method-menu"
                  data-align={methodMenuAlignEnd ? "end" : "start"}
                  data-placement={methodMenuAbove ? "above" : "below"}
                  role="menu"
                  aria-label="Merge method"
                  tabIndex={-1}
                >
                  {MERGE_METHODS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={method === option.value}
                      onClick={() => {
                        onMethodChange(option.value);
                        setMethodMenuOpen(false);
                      }}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        </FactoryActionBarSlot>

        <EffectStrip
          parts={isCantUndo
            ? [
              <>{methodMeta.verb} {oidNode} into {item.baseRef}</>,
              item.rollbackRisk.sub,
              <span className="factory-diff-del">Not cleanly revertable</span>,
            ]
            : [
              <>{methodMeta.verb} {oidNode} into {item.baseRef}</>,
              item.decision.readyReason === "low_risk"
                ? `Route: low-risk fast path (${
                  item.blast.docFiles > 0
                  && item.blast.logicFiles === 0
                  && item.blast.testFiles === 0
                  && (item.blast.depsConfigFiles ?? 0) === 0
                    ? "docs only"
                    : "low-risk diff"
                }, CI green)`
                : item.decision.readyReason === "github_approved"
                  ? "Route: GitHub approval on head, CI green"
                  : "Route: managed review (0 open findings), CI green",
              item.rollbackRisk.value,
            ]}
        />
        {secondaryRow}
        {feedbackComposer}
      </section>
    );
  }

  // 8. Draft PR -> Mark ready for review
  if (pr && pr.lifecycle === "open" && pr.draft && canMarkReady && item.headOid) {
    return (
      <section className="factory-decision-v3" data-kind="draft" aria-label="Decision" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">Draft · ready to promote</div>
        <FactoryActionBarSlot>
          <div className="factory-decision-v3__row">
            <button
              type="button"
              className="button button--primary factory-btn--lg"
              data-testid="factory-decision-primary"
              disabled={prepBusy}
              onClick={onMarkReady}
            >
              {prepBusy ? "Marking ready…" : "Mark ready for review"} <span className="factory-kbd" aria-hidden="true">⏎</span>
            </button>
          </div>
        </FactoryActionBarSlot>
        <EffectStrip
          parts={[
            <>Converts #{pr.number} from draft to ready on GitHub</>,
            "Triggers review and required checks",
          ]}
        />
        {secondaryRow}
        {autopilotOffHint}
        {feedbackComposer}
      </section>
    );
  }

  // 9. State-driven native actions (CI failed, Conflicts, Open findings, Needs review, Start thread)
  if (pr && nextAction?.type === "dispatch" && nextAction.action !== "merge" && nextAction.action !== "mark_ready") {
    const action = nextAction.action;
    let eyebrow = "Next step";
    let keyHint = "F";
    let effect: ReactNode[] = [oidNode ? <>Pinned to {oidNode}</> : "Pinned to head", "Never merges"];
    let buttonLabel = nextAction.label;

    if (action === "fix_ci") {
      const firstFail = item.evidence?.revisionState === "current"
        ? item.evidence.receipts.find((r) => (r.kind === "test" || r.kind === "integration") && (r.status === "failed" || r.status === "conflict"))?.name
        : undefined;
      const failCount = item.evidence?.revisionState === "current"
        ? item.evidence.receipts.filter((r) => (r.kind === "test" || r.kind === "integration") && (r.status === "failed" || r.status === "conflict")).length
        : 0;
      eyebrow = failCount > 0 ? `Blocked · ${failCount} ${failCount === 1 ? "check" : "checks"} failing` : "Blocked · checks failing";
      buttonLabel = firstFail ? `Fix ${firstFail}` : "Fix failing CI";
      effect = [
        <>Sends failing logs to {threadText} on {hostText}</>,
        oidNode ? <>Pinned to {oidNode}</> : "Pinned to head",
        "Never merges",
      ];
    } else if (action === "rebase") {
      eyebrow = `Blocked · conflicts with ${item.baseRef}`;
      effect = [
        <>{threadText} on {hostText} rebases {oidNode ?? "branch"} and pushes</>,
        "Review re-runs on the new head",
        "Never merges",
      ];
    } else if (action === "fix_findings") {
      eyebrow = "Blocked · open review findings";
      effect = [
        <>Sends open findings to {threadText} on {hostText}</>,
        oidNode ? <>Pinned to {oidNode}</> : "Pinned to head",
        "Never merges",
      ];
    } else if (action === "start_review") {
      eyebrow = "CI green · needs review";
      keyHint = "R";
      effect = [
        <>Runs an independent read-only review on {oidNode ?? "current head"}</>,
        "Never merges",
      ];
    } else if (action === "start_thread") {
      eyebrow = "No owning thread";
      keyHint = "⏎";
      effect = [
        "New worktree",
        item.projectLabel,
        "Stops at Human Review",
      ];
    }

    const effectId = `factory-decision-effect-${item.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    return (
      <section className="factory-decision-v3" data-kind={action} aria-label="Decision" data-testid="factory-decision-card">
        <div className="factory-decision-v3__eyebrow">{eyebrow}</div>
        <FactoryActionBarSlot>
          <div className="factory-decision-v3__row">
            <button
              type="button"
              className="button button--primary factory-btn--lg"
              data-testid="factory-decision-primary"
              aria-describedby={effectId}
              disabled={prepBusy}
              onClick={() => onDispatchNext(action)}
            >
              {prepBusy ? "Sending…" : buttonLabel} <span className="factory-kbd" aria-hidden="true">{keyHint}</span>
            </button>
          </div>
        </FactoryActionBarSlot>
        <EffectStrip id={effectId} parts={effect} />
        {secondaryRow}
        {autopilotOffHint}
        {feedbackComposer}
      </section>
    );
  }

  // 10. Non-actionable waiting / checks running / offline fallback
  return (
    <section className="factory-decision-v3" data-kind="waiting" aria-label="Decision" data-testid="factory-decision-card">
      <div className="factory-decision-v3__eyebrow">
        {nextAction?.type === "status" ? nextAction.label : item.decision.reasonLabel}
      </div>
      <EffectStrip
        parts={[
          item.reasonLine || "Waiting on current status",
          oidNode ? <>Head {oidNode}</> : "Observing repository",
        ]}
      />
      <div className="factory-decision-v3__secondary">
        <button type="button" className="button button--secondary factory-btn--sm" onClick={onRecheck}>
          <RefreshIcon size={13} />
          Re-check evidence
        </button>
        {openThreadButton}
        {closePrButton}
      </div>
      {autopilotOffHint}
    </section>
  );
}
