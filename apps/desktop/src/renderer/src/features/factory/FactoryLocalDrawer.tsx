import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import type { FactoryContinuationControlAction } from "@pwragent/shared/factory-continuation";
import {
  activeFactoryHandback,
  factoryBlockingReason,
  factoryHeldStepReason,
  factoryItemBudgetHold,
  factoryLocalHold,
  inspectOpenPrNowOverride,
  resolveStepPromptText,
  type FactoryAdvanceLocalStepOverrideKind,
  type FactoryAdvanceLocalStepRequestPayload,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLocalLandingMethod,
  type FactoryLocalItem,
  type FactoryProjectSkill,
  type FactoryPromptSnippet,
  type FactoryPublicationHandbackRequest,
  type FactoryPublicationHandbackResponse,
} from "@pwragent/shared/factory-workflow";
import type { FactoryBudgetHoldContext } from "@pwragent/shared/factory-budget-hold";
import { BranchIcon, CloseIcon, ThreadIcon } from "../../icons";
import { nextRovingIndex } from "../../lib/roving-index";
import { formatRelativeTime } from "../navigation/thread-time";
import { FactoryActionBarHost, FactoryActionBarScope, FactoryActionBarSlot } from "./FactoryActionBar";
import { FactoryPromptInlinePreview } from "./FactorySkillPromptComposer";
import { isPublicationWorkflow, launchApproval, launchUxActionState, stalledLaunchStep } from "./factory-launch-policy";
import { factoryVerifyRecovery } from "@pwragent/shared/factory-verify-recovery";
import { FactoryLaunchUxActionCard } from "./FactoryLaunchUxActionCard";
import { FactoryHandbackDialog } from "./FactoryHandbackDialog";
import { FactoryHandbackReceiptCard, FactoryLocalBlockingSection } from "./FactoryPublicationHandbackSection";
import { FactoryStageTrace } from "./FactoryStageTrace";
import { FactoryRepoPill } from "./FactoryQueueView";
import {
  resolveFactoryLocalDrawerOwnerCopy,
  resolveFactoryPrePrItemHostLabel,
} from "./factory-prepr-state";

/**
 * At 760px or less the drawer is a full-width sheet: its decision row pins to
 * an action bar below the scroller (FactoryActionBar).
 */
type LocalDrawerTab = "overview" | "log";
const LOCAL_DRAWER_TABS: readonly LocalDrawerTab[] = ["overview", "log"];

export function FactoryLocalDrawer(props: Parameters<typeof FactoryLocalDrawerSheet>[0]) {
  return (
    <FactoryActionBarScope label="Thread actions">
      <FactoryLocalDrawerSheet {...props} />
    </FactoryActionBarScope>
  );
}

function FactoryLocalDrawerSheet(props: {
  item: FactoryLocalItem;
  /** This machine's live budget and setup for the project. Never applied to a peer's branch. */
  budgetContext?: FactoryBudgetHoldContext;
  showRepo: boolean;
  closable?: boolean;
  autopilotOff?: boolean;
  snippets: readonly FactoryPromptSnippet[];
  skills: readonly FactoryProjectSkill[];
  busy?: boolean;
  canApprove?: boolean;
  error?: string;
  drawerRef: RefObject<HTMLElement | null>;
  titleRef: RefObject<HTMLHeadingElement | null>;
  onClose: () => void;
  onForgeSettings?: () => void;
  onHandback?: (request: FactoryPublicationHandbackRequest) => Promise<FactoryPublicationHandbackResponse>;
  onRefreshAfterHandback?: () => void;
  onOpenThread: (threadRef: string) => void;
  onEditWorkflow: () => void;
  onSetupSemiAuto?: () => void;
  onAdvanceStep: (params: {
    stepId: string;
    override?: FactoryAdvanceLocalStepOverrideKind;
    commitMessage?: string;
    branchName?: string;
    draft?: boolean;
    approval?: FactoryAdvanceLocalStepRequestPayload["approval"];
    verifyRetry?: FactoryAdvanceLocalStepRequestPayload["verifyRetry"];
    landing?: FactoryAdvanceLocalStepRequestPayload["landing"];
  }) => Promise<void> | void;
  onRunUxAction?: (request: FactoryLaunchUxActionRequestPayload) => Promise<void> | void;
  onControlContinuation?: (params: {
    action: FactoryContinuationControlAction;
    prKey?: string;
    prNumber?: number;
    prUrl?: string;
    loopEnabled?: boolean;
  }) => Promise<void> | void;
}) {
  const {
    item,
    showRepo,
    closable,
    autopilotOff,
    snippets,
    skills,
    busy,
    error,
    drawerRef,
    titleRef,
    onClose,
    onOpenThread,
    onEditWorkflow,
    onSetupSemiAuto,
    onAdvanceStep,
    onRunUxAction,
    onControlContinuation,
  } = props;

  const [activeTab, setActiveTab] = useState<LocalDrawerTab>("overview");
  const tabIdPrefix = useId();
  const tabRefs = useRef<Partial<Record<LocalDrawerTab, HTMLButtonElement | null>>>({});
  const [commitDialogOpen, setCommitDialogOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [confirmOpenPrNow, setConfirmOpenPrNow] = useState(false);
  const [landingMethod, setLandingMethod] = useState<FactoryLocalLandingMethod>("squash");
  const [handbackDialogOpen, setHandbackDialogOpen] = useState(false);
  const [pendingReceiptFocus, setPendingReceiptFocus] = useState<"active" | "ended" | null>(null);
  const handbackOpenerRef = useRef<HTMLButtonElement>(null);
  const receiptHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!pendingReceiptFocus) return;
    const state = item.run?.handback?.state;
    if ((pendingReceiptFocus === "active" && (state === "active" || state === "publishing"))
      || (pendingReceiptFocus === "ended" && state === "ended")) {
      receiptHeadingRef.current?.focus();
      setPendingReceiptFocus(null);
    }
  }, [pendingReceiptFocus, item.run?.handback?.state, item.run?.handback?.id]);

  const nextStep = item.disposition.nextStep;
  const { pausedAfter, stoppedTurn } = item.disposition;
  const protectedLate = isPublicationWorkflow(item);
  const activeHandback = protectedLate ? activeFactoryHandback(item) : undefined;
  const blocking = protectedLate ? factoryBlockingReason(item) : undefined;
  const stalled = stalledLaunchStep(item, Date.now());
  const localOnly = item.prMode === "local";
  const verify = item.plan.find((entry) => entry.step.kind === "verify");
  const decision = props.canApprove === false ? undefined : launchApproval(item);
  const approval = decision?.request.approval;
  const recovery = factoryVerifyRecovery(item);
  const recoveryStatus = useRef<HTMLParagraphElement>(null);
  const ux = launchUxActionState(item);
  // Later steps cannot pass until the operator settles the UX action, so its card holds the one primary button.
  const uxNeedsOperator = Boolean(ux && (ux.kind !== "pending" || ux.stalled));
  const isLanding = nextStep?.step.kind === "land_local" && !pausedAfter && !item.agentRunning;
  const landingHead = item.headOid;
  const landingBase = item.git.baseTipCommit;
  const activeStepIndex = nextStep ? item.plan.findIndex((entry) => entry.step.id === nextStep.step.id) : -1;
  const totalDirty = item.git.dirtyFiles + item.git.untrackedFiles;
  const ahead = item.git.baseAheadCommitCount ?? item.git.unpushedCommits;
  const behind = item.git.baseBehindCommitCount ?? (item.git.isBehindBase ? 1 : 0);
  const overrideInfo = useMemo(() => inspectOpenPrNowOverride(item.plan), [item.plan]);
  const now = Date.now();
  const localHold = factoryLocalHold(item.run, now);
  const isHeld = Boolean(localHold);
  const budgetHold = factoryItemBudgetHold(item, props.budgetContext ?? {}, now);
  const continuation = item.continuation;
  const continuationLoopEnabled = continuation?.loopEnabled ?? item.continuationLoopEnabled ?? false;
  const continuationPaused = Boolean(continuation?.pausedUntil && continuation.pausedUntil > now);

  const resolvedNextPrompt = nextStep?.step.kind === "prompt"
    ? resolveStepPromptText(nextStep.step, item.projectKey, snippets)
    : undefined;

  const branchLabel = item.detached ? "HEAD (detached)" : (item.branch ?? "HEAD");
  const ownerCopy = resolveFactoryLocalDrawerOwnerCopy(item);

  const workingTreeTile = totalDirty === 0
    ? { tone: "ok" as const, value: "Clean", sub: "Everything is committed" }
    : {
      tone: "info" as const,
      value: `${totalDirty} ${totalDirty === 1 ? "file" : "files"} +${item.git.dirtyAdditions} −${item.git.dirtyDeletions}`,
      sub: item.git.untrackedFiles > 0 ? `${item.git.untrackedFiles} untracked · not committed` : "Uncommitted changes",
    };

  const branchTile = item.git.conflictedFiles && item.git.conflictedFiles.length > 0
    ? {
      tone: "bad" as const,
      value: `Rebase stopped · ${item.git.conflictedFiles.length} ${item.git.conflictedFiles.length === 1 ? "file" : "files"}`,
      sub: "Resolve conflicts or abort rebase",
    }
    : behind > 0
      ? {
        tone: "warn" as const,
        value: `↓${behind} behind ${item.baseBranch}`,
        sub: ahead > 0 ? `↑${ahead} ahead · not pushed` : "Not pushed",
      }
      : {
        tone: "ok" as const,
        value: `↑${ahead} ahead · ↓0 behind`,
        sub: "Not pushed",
      };

  const reviewStale = localOnly && item.review.status === "clean"
    && (item.review.reviewedHeadOid !== item.headOid || item.review.baseOid !== item.git.baseTipCommit || totalDirty > 0);
  const reviewTile = reviewStale
    ? { tone: "warn" as const, value: "Review is stale", sub: "Run /review at current head and base" }
    : item.review.status === "clean"
    ? {
      tone: "ok" as const,
      value: "Reviewed · 0 open",
      sub: item.review.headOid ? `/review at ${item.review.headOid.slice(0, 7)}` : "Managed review clean",
    }
    : item.review.status === "running"
      ? { tone: "info" as const, value: "Review running", sub: "Managed /review in progress" }
      : item.review.status === "open"
        ? {
          tone: nextStep?.status === "blocked" ? ("warn" as const) : ("info" as const),
          value: `${item.review.open} open ${item.review.open === 1 ? "finding" : "findings"}`,
          sub: `Round ${Math.max(1, item.review.rounds)}`,
        }
        : { tone: "info" as const, value: "Not run", sub: ownerCopy.reviewNotRunSub };

  const primaryAction = (() => {
    if (protectedLate) {
      return decision
        ? { label: decision.label, onClick: () => onAdvanceStep(decision.request) }
        : { label: "Open thread", onClick: () => onOpenThread(item.threadRef) };
    }
    if (pausedAfter && nextStep) {
      return {
        label: `Continue to ${nextStep.step.label}`,
        onClick: () => onAdvanceStep({ stepId: pausedAfter.step.id, override: "continue_gate" }),
      };
    }
    if (!nextStep) {
      return {
        label: "Open thread",
        onClick: () => onOpenThread(item.threadRef),
      };
    }
    if (nextStep.status === "running" || item.agentRunning) {
      return {
        label: "Open thread",
        onClick: () => onOpenThread(item.threadRef),
      };
    }
    switch (nextStep.step.kind) {
      case "commit":
        if (localOnly && item.git.localDeliveryBranchReady === false) {
          return { label: "Open thread", onClick: () => onOpenThread(item.threadRef) };
        }
        return {
          label: "Ask thread to commit",
          onClick: () => onAdvanceStep({ stepId: nextStep.step.id }),
        };
      case "review":
        return {
          label: item.review.status === "open" && item.review.open > 0
            ? `Send ${item.review.open} ${item.review.open === 1 ? "finding" : "findings"} to thread`
            : "Run /review",
          onClick: () => onAdvanceStep({ stepId: nextStep.step.id }),
        };
      case "prompt":
        return {
          label: `Run ${nextStep.step.label}`,
          onClick: () => onAdvanceStep({ stepId: nextStep.step.id }),
        };
      case "rebase":
        return {
          label: localOnly && item.git.rebaseInProgress ? "Ask thread to finish rebase" : item.git.conflictedFiles && item.git.conflictedFiles.length > 0
            ? "Send conflicts to thread"
            : `Rebase onto ${item.baseBranch}`,
          onClick: () => onAdvanceStep({ stepId: nextStep.step.id }),
        };
      case "open_pr":
        return {
          label: nextStep.step.draft ? "Open draft PR" : "Open PR",
          onClick: () => onAdvanceStep({ stepId: nextStep.step.id, draft: nextStep.step.draft }),
        };
      case "verify":
        return { label: verify?.status === "blocked" ? "Retry Verify" : "Run Verify", onClick: () => onAdvanceStep({ stepId: nextStep.step.id }) };
      case "land_local":
        return {
          label: landingMethod === "squash" ? `Squash merge into ${item.baseBranch}` : `Fast-forward ${item.baseBranch}`,
          onClick: () => landingHead && landingBase ? onAdvanceStep({
            stepId: nextStep.step.id, landing: { method: landingMethod, headOid: landingHead, baseOid: landingBase },
          }) : undefined,
        };
    }
  })();

  const eyebrow = pausedAfter && nextStep
    ? `Paused after ${pausedAfter.step.label} · step ${activeStepIndex + 1} of ${item.plan.length} is ${nextStep.step.label}`
    : nextStep
      ? `Workflow · step ${activeStepIndex + 1} of ${item.plan.length} · ${nextStep.step.label}`
      : `Workflow · ${item.workflowName}`;

  const handleOpenPrNowClick = () => {
    if (overrideInfo.requiresConfirmation && !confirmOpenPrNow) {
      setConfirmOpenPrNow(true);
      return;
    }
    setConfirmOpenPrNow(false);
    const openPrStep = item.plan.find((entry) => entry.step.kind === "open_pr")?.step.id ?? "open_pr";
    void onAdvanceStep({ stepId: openPrStep, override: "open_pr_now" });
  };

  return (
    <aside
      ref={drawerRef}
      className="factory-drawer factory-local-drawer"
      aria-label={resolveFactoryPrePrItemHostLabel(item)
        ? `Pre-PR thread ${item.title} on ${resolveFactoryPrePrItemHostLabel(item)}`
        : `Local thread ${item.title}`}
      data-testid="factory-local-drawer"
    >
      <header className="factory-drawer-v3__head factory-local-drawer__header">
        <div className="factory-local-drawer__title-row">
          <span className="factory-branch-chip factory-mono" title={branchLabel}>
            <BranchIcon size={12} />
            <span>{branchLabel}</span>
          </span>
          {closable ? (
            <button
              type="button"
              className="factory-icon-button"
              aria-label="Close drawer"
              onClick={onClose}
            >
              <CloseIcon size={14} />
            </button>
          ) : null}
        </div>
        <h2 ref={titleRef} className="factory-drawer-v3__title" tabIndex={-1}>
          {item.title}
        </h2>
        <div className="factory-local-drawer__meta">
          <span className="factory-local-tag">
            {localOnly ? "LOCAL ONLY" : item.peer ? `${item.peer.instanceLabel.toUpperCase()} · NO PR` : "LOCAL · NO PR"}
          </span>
          {showRepo ? <FactoryRepoPill label={item.projectLabel} /> : null}
          <span>base {item.baseBranch}</span>
          {item.harnessLabel ? <span>{item.harnessLabel}</span> : null}
          <span>{item.peer ? `peer ${item.peer.instanceLabel}` : "this Mac"}</span>
          <span>{formatRelativeTime(item.lastActivityAt)}</span>
        </div>
        {item.badges.length > 0 ? (
          <div className="factory-step-badges-strip" data-testid="factory-step-badges">
            <span className="factory-step-badges-strip__label">Passed on this branch</span>
            {item.badges.map((badge) => (
              <span
                key={badge.stepId}
                className="factory-step-badge"
                data-stale={badge.stale ? "true" : "false"}
                title={badge.stale
                  ? `${badge.label} at ${badge.headOid.slice(0, 7)}; branch changed since so ${badge.stepLabel} runs again`
                  : `${badge.label} at ${badge.headOid.slice(0, 7)}`}
              >
                {badge.stale ? "↻" : "✓"} {badge.label}
              </span>
            ))}
          </div>
        ) : null}
      </header>

      <div className="factory-drawer-v3__scroll">
        {error ? <p className="factory-banner" role="alert">{error}</p> : null}

        {continuation && onControlContinuation ? (
          <section className="factory-decision-card factory-continuation-card" data-testid="factory-continuation-card">
            <div className="factory-decision-card__eyebrow">
              PR #{continuation.mergedPr.prNumber} merged
              {continuation.waveCount > 0 ? ` · Wave ${continuation.waveCount + 1}` : ""}
              {continuation.stranded ? " · caught up" : ""}
              {item.peer ? ` · ${item.peer.instanceLabel}` : ""}
            </div>
            {continuation.plan ? (
              <div className="factory-continuation-plan">
                <div className="factory-continuation-plan__head">
                  <strong>{continuation.plan.cardTitle}</strong>
                  <span>
                    {continuation.plan.completedSteps} of {continuation.plan.totalSteps} done · {continuation.plan.remainingSteps} remaining
                  </span>
                </div>
                {continuation.plan.nextSteps.length > 0 ? (
                  <ul className="factory-continuation-steps">
                    {continuation.plan.nextSteps.map((stepText, idx) => (
                      <li key={`${idx}-${stepText}`}>{stepText}</li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : (
              <p className="factory-ap-help">
                Multi-PR continuation loop is enabled for this thread. Start the next chunk on a fresh branch from <code>{item.baseBranch}</code>.
              </p>
            )}
            {continuation.status === "failed" && continuation.lastError ? (
              <p className="factory-banner" role="alert">{continuation.lastError}</p>
            ) : null}
            <div className="factory-decision-card__actions">
              <button
                type="button"
                className="button button--primary"
                data-testid="factory-continuation-start"
                disabled={busy}
                onClick={() => onControlContinuation({
                  action: "dispatch",
                  prKey: continuation.mergedPr.prKey,
                  prNumber: continuation.mergedPr.prNumber,
                  prUrl: continuation.mergedPr.prUrl,
                })}
              >
                {continuation.status === "failed" ? "Retry next chunk" : "Start next chunk"}
              </button>
              <button
                type="button"
                className="button button--secondary"
                data-testid="factory-continuation-dismiss"
                disabled={busy}
                onClick={() => onControlContinuation({
                  action: "dismiss",
                  prKey: continuation.mergedPr.prKey,
                  prNumber: continuation.mergedPr.prNumber,
                  prUrl: continuation.mergedPr.prUrl,
                })}
              >
                Dismiss
              </button>
              <button
                type="button"
                className="button button--ghost"
                onClick={() => onOpenThread(item.threadRef)}
              >
                <ThreadIcon size={13} /> Open thread
              </button>
            </div>
            <div className="factory-decision-card__autopilot">
              <span>
                {continuationPaused
                  ? "Auto-continuation is paused for this thread."
                  : continuation.autoEligible
                    ? "Semi-auto continuation is active for this project."
                    : continuationLoopEnabled
                      ? "Continuation loop is on for this thread."
                      : "Next waves surface here when each PR merges."}
              </span>
              <div className="factory-continuation-card__toggles">
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  disabled={busy}
                  onClick={() => onControlContinuation({
                    action: continuationPaused ? "resume" : "pause",
                  })}
                >
                  {continuationPaused ? "Resume continuation" : "Pause continuation"}
                </button>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  data-testid="factory-continuation-loop-toggle"
                  disabled={busy}
                  onClick={() => onControlContinuation({
                    action: "set_loop",
                    loopEnabled: !continuationLoopEnabled,
                  })}
                >
                  {continuationLoopEnabled ? "Loop: On" : "Loop: Off"}
                </button>
              </div>
            </div>
          </section>
        ) : null}

        <section className="factory-prepr-stepper" data-testid="factory-prepr-stepper">
          <div className="factory-prepr-stepper__head">
            <span className="factory-prepr-stepper__name">{item.workflowName}</span>
            <span className="factory-prepr-stepper__count">
              {activeStepIndex >= 0 ? `Step ${activeStepIndex + 1} of ${item.plan.length}` : `${item.plan.length} steps`}
            </span>
            {protectedLate && item.peer ? (
              <span>Configure PR Late on {item.peer.instanceLabel}</span>
            ) : (
              <button type="button" className="button button--ghost factory-btn--sm" onClick={onEditWorkflow}>
                {protectedLate ? "PR Late setup" : "Edit workflow"}
              </button>
            )}
          </div>
          <ol className="factory-prepr-stepper__list">
            {item.plan.map((entry, idx) => (
              <li key={entry.step.id} className="factory-prepr-step" data-status={entry.currentFailure ? "blocked" : entry.status}>
                <span className="factory-prepr-step__dot" aria-hidden="true">
                  {entry.status === "done"
                    ? "✓"
                    : entry.status === "blocked" || entry.currentFailure
                      ? "✕"
                      : entry.status === "skipped"
                        ? "–"
                        : entry.status === "running"
                          ? "◌"
                          : idx + 1}
                </span>
                <div className="factory-prepr-step__text">
                  <div className="factory-prepr-step__label">
                    {entry.step.label}
                    {entry.step.kind !== "open_pr" && entry.step.gate === "pause" ? " ⏸" : ""}
                  </div>
                  {entry.subLabel ? (
                    <div className="factory-prepr-step__sub">{entry.subLabel}</div>
                  ) : null}
                </div>
              </li>
            ))}
          </ol>
          <div className="factory-prepr-stepper__foot">
            {localOnly ? `Local delivery · ${item.baseBranch}` : item.prMode === "late"
              ? "Nothing is pushed until Open PR. CI, GitHub review and merging then follow the normal PR flow."
              : "CI and review run on GitHub after the PR opens."}
          </div>
        </section>

        <section className="factory-local-proof" data-testid="factory-local-proof" aria-label={ownerCopy.proofAriaLabel}>
          <div className="factory-proof-tile" data-tone={localOnly ? verify?.status === "done" ? "ok" : "warn" : workingTreeTile.tone}>
            <div className="factory-proof-tile__k">{localOnly ? "Verify" : "Working tree"}</div>
            <div className="factory-proof-tile__v">{localOnly ? verify?.status === "done" ? "Passed" : verify?.subLabel ?? "Pending" : workingTreeTile.value}</div>
            <div className="factory-proof-tile__s">{localOnly ? "Repository commands" : workingTreeTile.sub}</div>
          </div>
          <div className="factory-proof-tile" data-tone={branchTile.tone}>
            <div className="factory-proof-tile__k">Branch vs {item.baseBranch}</div>
            <div className="factory-proof-tile__v">{branchTile.value}</div>
            <div className="factory-proof-tile__s">{localOnly ? workingTreeTile.sub : branchTile.sub}</div>
          </div>
          {item.prMode !== "early" ? (
            <div className="factory-proof-tile" data-tone={reviewTile.tone}>
              <div className="factory-proof-tile__k">{localOnly ? "Local review" : ownerCopy.reviewTileTitle}</div>
              <div className="factory-proof-tile__v">{reviewTile.value}</div>
              <div className="factory-proof-tile__s">{reviewTile.sub}</div>
            </div>
          ) : null}
          <div className="factory-proof-tile" data-tone="ok">
            <div className="factory-proof-tile__k">Blast radius</div>
            <div className="factory-proof-tile__v">
              +{item.git.branchAdditions ?? item.git.dirtyAdditions} −{item.git.branchDeletions ?? item.git.dirtyDeletions} · ↑{ahead}
            </div>
            <div className="factory-proof-tile__s">{ownerCopy.blastRadiusSub}</div>
          </div>
        </section>
        <p className="factory-local-proof__note">
          {localOnly ? "Landing updates the local branch on this machine." : item.prMode === "late"
            ? "No CI yet. CI starts when the PR opens; PR late keeps pushes off GitHub until then."
            : "No PR yet. CI starts when you open the PR."}
        </p>

        {protectedLate && item.run && (
          <FactoryStageTrace key={item.threadRef} reference={item.threadRef} run={item.run} peerInstanceId={item.peer?.instanceId}
            head={item.headOid} base={item.git.baseTipCommit} policyKey={item.policyKey} hideCurrentReason />
        )}
        <FactoryLaunchUxActionCard
          item={item}
          busy={busy}
          canApprove={props.canApprove}
          onOpenThread={onOpenThread}
          onRunUxAction={onRunUxAction}
        />
        <section className="factory-decision-card" data-testid="factory-decision-card">
          {protectedLate ? (
            <FactoryHandbackReceiptCard
              item={item}
              busy={busy}
              receiptHeadingRef={receiptHeadingRef}
              onAction={props.onHandback}
              onReturned={() => {
                setPendingReceiptFocus("ended");
                props.onRefreshAfterHandback?.();
              }}
            />
          ) : null}
          {protectedLate ? (
            <FactoryLocalBlockingSection
              item={item}
              approval={approval}
              busy={busy}
              canApprove={props.canApprove}
              handbackOpenerRef={handbackOpenerRef}
              onEditWorkflow={onEditWorkflow}
              onForgeSettings={props.onForgeSettings}
              onAdvanceStep={onAdvanceStep}
              onOpenHandback={props.onHandback ? () => setHandbackDialogOpen(true) : undefined}
            />
          ) : null}
          {recovery && !activeHandback && <p role="status" ref={recoveryStatus} tabIndex={-1}>
            {recovery.explanation === "Verification failed." ? "" : recovery.explanation + " "}{recovery.detail}
            {recovery.automatic && " If Verify passes, Factory may open the PR automatically."}
          </p>}
          {approval && !activeHandback && !isHeld && !stoppedTurn && (
            <p className="factory-stage-trace">
              Approve once for <code>{approval.headOid}</code> on base <code>{approval.baseOid}</code>
              {" "}with policy <code>{approval.policyKey}</code>.
            </p>
          )}
          {protectedLate && !blocking && !activeHandback && !item.disposition.auto && item.disposition.pillKind === "blocked"
            && !nextStep?.blockedReason && <p className="factory-field__help" role="status">{item.disposition.reasonLine}</p>}
          {stalled && <p role="status">{item.plan.find(row => row.step.id === stalled.stepId)?.step.label ?? "Step"} has no active turn.
            Check the thread and the forge before starting more work.</p>}
          {protectedLate && !blocking && nextStep?.blockedReason && <p>{nextStep.blockedReason}</p>}
          <div className="factory-decision-card__eyebrow">{eyebrow}</div>
          {resolvedNextPrompt ? (
            <div className="factory-decision-card__quote">
              <FactoryPromptInlinePreview text={resolvedNextPrompt.text} skills={skills} />
            </div>
          ) : null}
          {isLanding && <div className="factory-field">
            <span className="factory-field__label">Land by</span>
            <div className="factory-segmented factory-landing-method" role="radiogroup" aria-label="Local landing method"
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
                event.preventDefault();
                const next = landingMethod === "squash" ? "fast_forward" : "squash";
                setLandingMethod(next);
                event.currentTarget.querySelectorAll("button")[next === "squash" ? 0 : 1]?.focus();
              }}>
              {(["squash", "fast_forward"] as const).map((method) => (
                <button key={method} type="button" role="radio" aria-checked={landingMethod === method}
                  tabIndex={landingMethod === method ? 0 : -1} onClick={() => setLandingMethod(method)}>
                  {method === "squash" ? "Squash merge" : "Fast-forward"}
                </button>
              ))}
            </div>
            <p className="factory-field__help factory-mono">
              {landingMethod === "squash" ? item.title : `Land ${ahead} ${ahead === 1 ? "commit" : "commits"} as written`}
              {landingHead && landingBase ? ` · ${landingHead.slice(0, 7)} onto ${landingBase.slice(0, 7)}` : ""}
            </p>
            {item.localLandingWarning && <p className="factory-field__help" role="status">{item.localLandingWarning}</p>}
          </div>}
          {/* Remounting with the UX card keeps its actions first in the pinned bar. */}
          <FactoryActionBarSlot key={ux ? "after-ux" : "only"}>
            <div className="factory-decision-card__actions">
              <button
                type="button"
                className={`button ${uxNeedsOperator ? "button--secondary" : "button--primary"}`}
                disabled={busy || (isLanding && (!landingHead || !landingBase || totalDirty > 0 || nextStep.status !== "current"))}
                onClick={event => {
                  if (recovery && event.detail > 1) return;
                  if (recovery && stoppedTurn) recoveryStatus.current?.focus();
                  primaryAction.onClick();
                }}
              >
                {primaryAction.label}
              </button>

              {!protectedLate && nextStep?.step.kind === "commit" && (!localOnly || item.git.localDeliveryBranchReady !== false) && totalDirty > 0 && !item.agentRunning ? (
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={busy}
                  onClick={() => setCommitDialogOpen((open) => !open)}
                >
                  Commit…
                </button>
              ) : null}

              {!protectedLate && !localOnly && nextStep?.step.kind === "prompt" && !item.agentRunning ? (
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={busy}
                  onClick={() => onAdvanceStep({ stepId: nextStep.step.id, override: "skip" })}
                >
                  Skip step
                </button>
              ) : null}

              {!protectedLate && !localOnly && nextStep?.step.kind === "review" && nextStep.status === "blocked" ? (
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={busy}
                  onClick={() => onAdvanceStep({ stepId: nextStep.step.id, override: "continue_without_fixing" })}
                >
                  Continue without fixing
                </button>
              ) : null}

              {!protectedLate && nextStep?.step.kind === "rebase" && (item.git.rebaseInProgress || item.git.conflictedFiles && item.git.conflictedFiles.length > 0) ? (
                <button
                  type="button"
                  className="button button--secondary"
                  disabled={busy}
                  onClick={() => onAdvanceStep({ stepId: nextStep.step.id, override: "abort_rebase" })}
                >
                  Abort rebase
                </button>
              ) : null}

              {primaryAction.label !== "Open thread" ? (
                <button
                  type="button"
                  className="button button--ghost"
                  onClick={() => onOpenThread(item.threadRef)}
                >
                  <ThreadIcon size={13} /> Open thread
                </button>
              ) : null}
            </div>
          </FactoryActionBarSlot>

          {commitDialogOpen && (!localOnly || item.git.localDeliveryBranchReady !== false) ? (
            <div className="factory-local-commit-box">
              <label className="factory-ap-field">
                <span>{ownerCopy.commitLabel}</span>
                <input
                  type="text"
                  className="factory-input"
                  placeholder="fix(desktop): describe changes"
                  value={commitMessage}
                  onChange={(event) => setCommitMessage(event.target.value)}
                />
              </label>
              <div className="factory-local-commit-box__actions">
                <button
                  type="button"
                  className="button button--primary factory-btn--sm"
                  disabled={busy || !commitMessage.trim()}
                  onClick={() => {
                    const msg = commitMessage.trim();
                    setCommitDialogOpen(false);
                    setCommitMessage("");
                    void onAdvanceStep({
                      stepId: nextStep?.step.id ?? "commit",
                      override: "commit_only",
                      commitMessage: msg,
                    });
                  }}
                >
                  {ownerCopy.commitButton}
                </button>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  onClick={() => setCommitDialogOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}

          {!protectedLate && item.prMode === "late" && !item.agentRunning && nextStep?.step.kind !== "open_pr" && totalDirty === 0 ? (
            <div className="factory-decision-card__override">
              <button
                type="button"
                className="button button--ghost factory-btn--sm"
                disabled={busy}
                onClick={handleOpenPrNowClick}
              >
                Open PR now
              </button>
              <span className="factory-ap-help">
                Skips {overrideInfo.skippedSteps.map((s) => s.step.label).join(", ") || "remaining pre-PR steps"}.
              </span>
            </div>
          ) : null}

          {!protectedLate && confirmOpenPrNow ? (
            <div className="factory-workflow-banner" role="alertdialog" aria-label="Confirm Open PR now">
              <span>
                Skip paused {overrideInfo.skippedPauseGates.length === 1 ? "gate" : "gates"} (
                {overrideInfo.skippedPauseGates.map((s) => s.step.label).join(", ")}) and push/open PR now?
              </span>
              <div className="factory-workflow-banner__actions">
                <button
                  type="button"
                  className="button button--primary factory-btn--sm"
                  onClick={handleOpenPrNowClick}
                >
                  Confirm Open PR
                </button>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  onClick={() => setConfirmOpenPrNow(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}

          <div className="factory-decision-card__autopilot">
            {protectedLate ? (
              <>
                {budgetHold ? <div className="factory-budget-hold" data-testid="factory-budget-hold">
                  <p>
                    {localHold?.stepLabel && localHold.stepId !== nextStep?.step.id ? `${localHold.stepLabel} was refused. ` : ""}
                    {budgetHold.summary}
                    {item.peer && budgetHold.state !== "no_effect"
                      ? ` Check the budget and resume on ${item.peer.instanceLabel || "the owning machine"}.` : ""}
                  </p>
                  <p className="factory-budget-hold__recorded">{budgetHold.recorded.text}</p>
                </div> : <span>
                  {isHeld ? factoryHeldStepReason(localHold, nextStep?.step.id) ?? "This thread is paused."
                    : stoppedTurn && nextStep?.status === "blocked" && nextStep.step.kind === "verify"
                      ? "Accepting the stopped turn leaves Verify blocked until you choose Retry Verify."
                    : stoppedTurn && nextStep
                      ? `The last turn in this thread ${stoppedTurn.status === "failed" ? "failed" : "was stopped"}, so Factory is waiting. `
                        + `It continues after another turn completes${decision ? `, or ${item.run?.running ? "continue" : "start"} ${nextStep.step.label} now` : ""}.`
                      : "Manage eligibility and permissions on the owning machine."}
                </span>}
                {isHeld && !item.peer && budgetHold?.state !== "no_effect" && <button type="button" className="factory-link-btn" disabled={busy}
                  onClick={() => onAdvanceStep({ stepId: nextStep?.step.id ?? "commit", override: "release_hold" })}>
                  Resume for this thread
                </button>}
              </>
            ) : autopilotOff ? (
              <>
                <span>Autopilot is off for {item.projectLabel}; each step waits for you.</span>
                {onSetupSemiAuto ? (
                  <button type="button" className="button button--ghost factory-btn--sm" onClick={onSetupSemiAuto}>
                    Set up Semi-auto
                  </button>
                ) : null}
              </>
            ) : (
              <>
                <span>
                  {isHeld
                    ? "Autopilot is paused for this thread."
                    : item.disposition.auto
                      ? `Semi-auto is ready to advance ${nextStep?.step.label ?? "this workflow"}.`
                      : localOnly ? "Landing stays with you." : "Merging always stays with you."}
                </span>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  onClick={() => onAdvanceStep({
                    stepId: nextStep?.step.id ?? "commit",
                    override: isHeld ? "release_hold" : "hold",
                  })}
                >
                  {isHeld ? "Resume for this thread" : "Pause for this thread"}
                </button>
              </>
            )}
            {!continuation && onControlContinuation ? (
              <button
                type="button"
                className="button button--ghost factory-btn--sm"
                data-testid="factory-continuation-loop-toggle"
                disabled={busy}
                onClick={() => onControlContinuation({
                  action: "set_loop",
                  loopEnabled: !continuationLoopEnabled,
                })}
              >
                {continuationLoopEnabled ? "Continue after merge: On" : "Continue after merge"}
              </button>
            ) : null}
          </div>
        </section>

        <div
          className="factory-drawer-tabs"
          role="tablist"
          aria-label={ownerCopy.tabsAriaLabel}
          onKeyDown={(event) => {
            const next = nextRovingIndex(LOCAL_DRAWER_TABS.indexOf(activeTab), LOCAL_DRAWER_TABS.length, event.key);
            const tab = next === undefined ? undefined : LOCAL_DRAWER_TABS[next];
            if (!tab) return;
            event.preventDefault();
            setActiveTab(tab);
            tabRefs.current[tab]?.focus();
          }}
        >
          <button
            ref={(element) => { tabRefs.current.overview = element; }}
            id={`${tabIdPrefix}-tab-overview`}
            type="button"
            role="tab"
            aria-selected={activeTab === "overview"}
            aria-controls={`${tabIdPrefix}-panel`}
            tabIndex={activeTab === "overview" ? 0 : -1}
            onClick={() => setActiveTab("overview")}
          >
            Overview
          </button>
          <button
            ref={(element) => { tabRefs.current.log = element; }}
            id={`${tabIdPrefix}-tab-log`}
            type="button"
            role="tab"
            aria-selected={activeTab === "log"}
            aria-controls={`${tabIdPrefix}-panel`}
            tabIndex={activeTab === "log" ? 0 : -1}
            onClick={() => setActiveTab("log")}
          >
            Workflow log ({item.run?.log?.length ?? 0})
          </button>
        </div>

        <div id={`${tabIdPrefix}-panel`} role="tabpanel" aria-labelledby={`${tabIdPrefix}-tab-${activeTab}`}>
          {activeTab === "overview" ? (
            <div className="factory-local-overview">
              <div className="factory-ap-field__label">{ownerCopy.overviewHeading}</div>
              <ul className="factory-local-overview__list">
                <li>Branch: <code>{branchLabel}</code> targeting <code>{item.baseBranch}</code></li>
                <li>Working tree: {workingTreeTile.value}</li>
                <li>Commits: ↑{ahead} ahead · ↓{behind} behind {item.baseBranch}</li>
                <li>Workflow: {item.workflowName} ({localOnly ? "Local delivery" : item.prMode === "late" ? "PR late" : "PR early"})</li>
              </ul>
            </div>
          ) : (
            <div className="factory-local-log">
              {item.run?.log && item.run.log.length > 0 ? (
                <ul className="factory-local-log__list">
                  {[...item.run.log].reverse().map((entry, idx) => (
                    <li key={`${entry.at}-${idx}`} className="factory-local-log__entry">
                      <span className="factory-mono">{entry.stepLabel}</span>
                      <span>{entry.event}{entry.badge ? ` · ✓ ${entry.badge}` : ""}{entry.detail ? ` · ${entry.detail}` : ""}</span>
                      {entry.headOid ? <span className="factory-mono">{entry.headOid.slice(0, 7)}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="factory-ap-help">No workflow transitions recorded yet for this branch.</p>
              )}
            </div>
          )}
        </div>
      </div>
      <FactoryActionBarHost />
      {handbackDialogOpen && props.onHandback ? (
        <FactoryHandbackDialog
          item={item}
          returnFocus={handbackOpenerRef}
          onAction={props.onHandback}
          onConfirmed={() => {
            setPendingReceiptFocus("active");
            setHandbackDialogOpen(false);
            props.onRefreshAfterHandback?.();
          }}
          onClose={() => setHandbackDialogOpen(false)}
        />
      ) : null}
    </aside>
  );
}
