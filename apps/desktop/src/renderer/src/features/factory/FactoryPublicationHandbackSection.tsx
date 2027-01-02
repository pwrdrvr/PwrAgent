import { useEffect, useId, useRef, useState, type RefObject } from "react";
import {
  activeFactoryHandback,
  FACTORY_UNCONFIRMED_PR_REASON,
  factoryBlockingAction,
  factoryBlockingReason,
  factoryHandbackMismatchReason,
  type FactoryAdvanceLocalStepRequestPayload,
  type FactoryLocalItem,
  type FactoryPublicationHandbackRequest,
  type FactoryPublicationHandbackResponse,
} from "@pwragent/shared/factory-workflow";
import { handbackUnavailableReason } from "./factory-launch-policy";

export function FactoryHandbackReceiptCard(props: {
  item: FactoryLocalItem;
  busy?: boolean;
  receiptHeadingRef: RefObject<HTMLHeadingElement | null>;
  onAction?: (request: FactoryPublicationHandbackRequest) => Promise<FactoryPublicationHandbackResponse>;
  onReturned?: () => void;
}) {
  const { item, busy, receiptHeadingRef, onAction, onReturned } = props;
  const [confirmReturn, setConfirmReturn] = useState(false);
  const [returning, setReturning] = useState(false);
  const [returnError, setReturnError] = useState<string>();
  const returnOpenerRef = useRef<HTMLButtonElement>(null);
  const returnConfirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (confirmReturn) returnConfirmRef.current?.focus();
  }, [confirmReturn]);

  const handback = item.run?.handback;
  const unconfirmed = Boolean(item.unconfirmedPr || item.disposition.pill === "PR unconfirmed");
  if (!handback && !unconfirmed) return null;

  const active = activeFactoryHandback(item);
  const mismatch = handback && (handback.state === "active" || handback.state === "publishing")
    ? factoryHandbackMismatchReason(handback, {
      projectKey: item.ownerProjectKey ?? item.projectKey,
      worktreePath: item.worktreePath,
      branch: item.branch,
      detached: item.detached,
      headOid: item.headOid,
      baseBranch: item.baseBranch,
      policyKey: item.policyKey,
      requireCheckout: true,
    })
    : undefined;

  const handleConfirmReturn = async () => {
    if (!onAction || !active || returning) return;
    setReturning(true);
    setReturnError(undefined);
    try {
      await onAction({
        action: "return",
        backend: active.backend,
        threadId: active.threadId,
        handbackId: active.id,
      });
      setConfirmReturn(false);
      onReturned?.();
    } catch (cause) {
      setReturnError(cause instanceof Error ? cause.message : "Could not return publication to PR Late.");
    } finally {
      setReturning(false);
    }
  };

  if (unconfirmed) {
    const head10 = (item.headOid ?? handback?.headOid ?? "").slice(0, 10);
    return (
      <div className="factory-handback-card" data-state="unconfirmed" data-testid="factory-handback-receipt">
        <h3 ref={receiptHeadingRef} tabIndex={-1}>
          PR unconfirmed{head10 ? ` · ${head10}` : ""}
        </h3>
        <p role="status">{FACTORY_UNCONFIRMED_PR_REASON}</p>
      </div>
    );
  }

  if (!handback) return null;

  if (active && active.state === "publishing") {
    return (
      <div className="factory-handback-card" data-state="publishing" data-testid="factory-handback-receipt">
        <h3 ref={receiptHeadingRef} tabIndex={-1}>
          Opening PR from this thread · {active.headOid.slice(0, 10)}
        </h3>
        <p>
          This thread is opening the PR for <code>{active.headOid}</code> on <code>{active.branch}</code> → <code>{active.baseBranch}</code>.
          PR Late stays paused until it finishes.
        </p>
        <p className="factory-handback-card__meta">
          Receipt <code>{active.id}</code> · Handed back from {active.blocking.stepLabel}: {active.blocking.reason}
        </p>
      </div>
    );
  }

  if (active && active.state === "active") {
    return (
      <div className="factory-handback-card" data-state="active" data-testid="factory-handback-receipt">
        <h3 ref={receiptHeadingRef} tabIndex={-1}>
          Publication handed to this thread · {active.headOid.slice(0, 10)}
        </h3>
        <p>
          PR Late won&apos;t advance or open a PR for <code>{active.headOid}</code> on <code>{active.branch}</code> → <code>{active.baseBranch}</code>.
          Ask this thread to push this exact commit and call <code>create_pull_request</code>, or return publication to PR Late.
        </p>
        <p className="factory-handback-card__meta">
          Receipt <code>{active.id}</code> · Handed back {new Date(active.confirmedAt).toLocaleString()} · Settings → Git → Agent forge tools still applies.
        </p>
        <p className="factory-handback-card__meta">
          Handed back from {active.blocking.stepLabel}: {active.blocking.reason}
        </p>
        {returnError ? <p role="alert">{returnError}</p> : null}
        {!item.peer && onAction ? (
          confirmReturn ? (
            <div className="factory-handback__confirm" role="group" aria-label="Confirm return to PR Late">
              <p>Return publication to PR Late? It can continue its steps on this commit.</p>
              <div className="factory-handback__confirm-actions">
                <button
                  ref={returnConfirmRef}
                  type="button"
                  className="button button--primary factory-btn--sm"
                  disabled={busy || returning}
                  data-testid="factory-handback-return-confirm"
                  onClick={() => void handleConfirmReturn()}
                >
                  {returning ? "Returning…" : "Return to PR Late"}
                </button>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  disabled={returning}
                  onClick={() => {
                    setConfirmReturn(false);
                    setReturnError(undefined);
                    requestAnimationFrame(() => returnOpenerRef.current?.focus());
                  }}
                >
                  Keep with thread
                </button>
              </div>
            </div>
          ) : (
            <button
              ref={returnOpenerRef}
              type="button"
              className="button button--secondary factory-btn--sm"
              disabled={busy}
              data-testid="factory-handback-return"
              onClick={() => {
                setReturnError(undefined);
                setConfirmReturn(true);
              }}
            >
              Return to PR Late
            </button>
          )
        ) : null}
      </div>
    );
  }

  if (handback.state === "published") {
    return (
      <div className="factory-handback-card" data-state="published" data-testid="factory-handback-receipt">
        <h3 ref={receiptHeadingRef} tabIndex={-1}>
          {handback.prNumber ? `PR #${handback.prNumber} opened from handback` : "PR opened from handback"} · {handback.headOid.slice(0, 10)}
        </h3>
        <p>
          Opened from commit <code>{handback.headOid}</code> on <code>{handback.branch}</code>.
        </p>
        <p className="factory-handback-card__meta">
          Receipt <code>{handback.id}</code> · Handed back from {handback.blocking.stepLabel}: {handback.blocking.reason}
        </p>
      </div>
    );
  }

  const endedBecause = handback.endReason ?? mismatch ?? "the branch changed";
  return (
    <div className="factory-handback-card" data-state="ended" data-testid="factory-handback-receipt">
      <h3 ref={receiptHeadingRef} tabIndex={-1}>
        Handback ended · PR Late owns publication again
      </h3>
      <p>
        Previous handback for <code>{handback.headOid}</code> ended because {endedBecause}.
      </p>
      <p className="factory-handback-card__meta">
        Receipt <code>{handback.id}</code> · Handed back from {handback.blocking.stepLabel}: {handback.blocking.reason}
      </p>
    </div>
  );
}

export function FactoryLocalBlockingSection(props: {
  item: FactoryLocalItem;
  approval?: FactoryAdvanceLocalStepRequestPayload["approval"];
  busy?: boolean;
  canApprove?: boolean;
  handbackOpenerRef: RefObject<HTMLButtonElement | null>;
  onEditWorkflow: () => void;
  onForgeSettings?: () => void;
  onAdvanceStep: (params: {
    stepId: string;
    override?: "skip";
    approval?: FactoryAdvanceLocalStepRequestPayload["approval"];
  }) => Promise<void> | void;
  onOpenHandback?: () => void;
}) {
  const {
    item,
    approval,
    busy,
    canApprove,
    handbackOpenerRef,
    onEditWorkflow,
    onForgeSettings,
    onAdvanceStep,
    onOpenHandback,
  } = props;
  const unavailableId = useId();
  const blocking = factoryBlockingReason(item);
  if (!blocking) return null;
  // Unconfirmed PR is already surfaced in the receipt card right above.
  if (blocking.source === "unconfirmed_pr") return null;

  const activeHandback = activeFactoryHandback(item);
  const { nextStep, pausedAfter, stoppedTurn } = item.disposition;
  const issue = item.plan.find((entry) => entry.currentFailure);
  const head10 = (blocking.headOid ?? item.headOid ?? "").slice(0, 10);
  const headingSuffix = head10 ? ` · ${head10}` : "";
  const heading = blocking.source === "failed"
    ? `${blocking.stepLabel} failed${headingSuffix}`
    : blocking.source === "ux"
      ? `${blocking.stepLabel} waiting for UX review${headingSuffix}`
      : blocking.source === "quota"
        ? `${blocking.stepLabel} waiting for quota${headingSuffix}`
        : `${blocking.stepLabel} not started${headingSuffix}`;
  const runningTurnNote = activeHandback
    ? "A turn is running. PR Late stays paused while publication is handed to this thread."
    : blocking.source === "failed" && blocking.recoverable
      ? "A turn is running. Retry becomes available when it ends and the branch is clean."
      : blocking.source === "ux"
        ? "A turn is running. PR Late continues when the UX child clears this commit."
        : blocking.source === "quota"
          ? "A turn is running. PR Late continues when plan quota returns."
          : "A turn is running. PR Late stays held until this is resolved or handed back.";
  const actionCopy = factoryBlockingAction(blocking, item.harnessLabel ?? item.backend);
  const unavailable = canApprove === false ? "Refresh Factory first." : handbackUnavailableReason(item);
  const canSkipPrompt = Boolean(
    !activeHandback
    && approval
    && !stoppedTurn
    && !pausedAfter
    && issue
    && nextStep?.step.id === issue.step.id
    && issue.step.kind === "prompt"
    && issue.step.id !== "investigate"
    && item.canSkipPrompt,
  );

  return (
    <div className="factory-stage-trace factory-handback-blocking" data-testid="factory-blocking-section">
      <strong>{heading}</strong>
      <p role="status">{blocking.reason}</p>
      {item.agentRunning ? (
        <p>{runningTurnNote}</p>
      ) : null}
      {item.peer ? (
        <p>Act on {item.peer.instanceLabel}. Only that computer can hand back publication.</p>
      ) : (
        <>
          <p>{actionCopy}</p>
          <div className="factory-handback-blocking__links">
            <button type="button" className="factory-link-btn" onClick={onEditWorkflow}>
              Choose models or exclude this thread
            </button>
            {onForgeSettings ? (
              <button type="button" className="factory-link-btn" onClick={onForgeSettings}>
                Agent forge tools
              </button>
            ) : null}
            {canSkipPrompt && issue ? (
              <button
                type="button"
                className="factory-link-btn"
                disabled={busy}
                onClick={() => onAdvanceStep({ stepId: issue.step.id, approval, override: "skip" })}
              >
                Skip {issue.step.label} for this commit
              </button>
            ) : null}
          </div>
          {!activeHandback && onOpenHandback ? (
            <div className="factory-handback-blocking__control">
              <button
                ref={handbackOpenerRef}
                type="button"
                className="button button--secondary factory-btn--sm"
                aria-disabled={unavailable || busy ? "true" : undefined}
                aria-describedby={unavailable ? unavailableId : undefined}
                data-testid="factory-handback-open"
                onClick={() => {
                  if (unavailable || busy) return;
                  onOpenHandback();
                }}
              >
                Hand back publication…
              </button>
              {unavailable ? (
                <p id={unavailableId} className="factory-handback__hint">
                  Hand back unavailable. {unavailable}
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
