import { useState } from "react";
import {
  FACTORY_UX_MODEL,
  FACTORY_UX_REASONING_EFFORT,
  FACTORY_UX_TITLE,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import { ThreadIcon } from "../../icons";
import { isPublicationWorkflow } from "./factory-launch-policy";

type ConfirmMode = "restart" | "design" | "review";

export function FactoryLaunchUxActionCard(props: {
  item: FactoryLocalItem;
  busy?: boolean;
  canApprove?: boolean;
  onOpenThread: (threadRef: string) => void;
  onRunUxAction?: (request: FactoryLaunchUxActionRequestPayload) => Promise<void> | void;
}) {
  const { item, busy, canApprove, onOpenThread, onRunUxAction } = props;
  const ux = !item.peer && isPublicationWorkflow(item) ? item.uxAction : undefined;
  const bindingKey = ux
    ? `${item.threadRef}:${ux.kind}:${ux.headOid}:${ux.baseOid}:${ux.policyKey}:${ux.childThreadId ?? ""}`
    : "";
  const [confirmState, setConfirmState] = useState<{
    key: string;
    mode?: ConfirmMode;
    restartConsented: boolean;
  }>({ key: bindingKey, restartConsented: false });

  if (!ux) return null;

  const activeConfirm = confirmState.key === bindingKey ? confirmState.mode : undefined;
  const restartConsented = confirmState.key === bindingKey && confirmState.restartConsented;
  const totalDirty = item.git.dirtyFiles + item.git.untrackedFiles;
  const disabled = Boolean(
    busy
    || canApprove === false
    || !onRunUxAction
    || item.agentRunning
    || totalDirty > 0
    || item.git.rebaseInProgress
    || item.git.conflictedFiles?.length,
  );
  const shortHead = ux.headOid.slice(0, 10);
  const shortBaseline = ux.restartBaselineOid?.slice(0, 10);
  const shortDesign = ux.designHeadOid?.slice(0, 10);
  const branchLabel = item.branch ?? "this branch";

  const eyebrow = ux.kind === "restart_design"
    ? "Upfront UX evidence · Clean restart required"
    : ux.kind === "start_design"
      ? "Upfront UX evidence · Operator approval required"
      : ux.kind === "review_implementation"
        ? "UX review · Same-child approval required"
        : `${FACTORY_UX_TITLE} · Running`;

  const openConfirm = (mode: ConfirmMode) => {
    setConfirmState({ key: bindingKey, mode, restartConsented: false });
  };

  const decline = () => {
    setConfirmState({ key: bindingKey, mode: undefined, restartConsented: false });
  };

  const submitRestart = () => {
    if (!onRunUxAction || !ux.restartBaselineOid || !restartConsented) return;
    decline();
    void onRunUxAction({
      action: "restart_baseline",
      projectKey: item.projectKey,
      backend: item.backend,
      threadId: item.threadId,
      restartConsent: {
        headOid: ux.headOid,
        baseOid: ux.baseOid,
        policyKey: ux.policyKey,
        baselineOid: ux.restartBaselineOid,
      },
    });
  };

  const submitDesign = () => {
    if (!onRunUxAction) return;
    decline();
    void onRunUxAction({
      action: "start_design",
      projectKey: item.projectKey,
      backend: item.backend,
      threadId: item.threadId,
      approval: {
        headOid: ux.headOid,
        baseOid: ux.baseOid,
        policyKey: ux.policyKey,
      },
    });
  };

  const submitReview = () => {
    if (!onRunUxAction || !ux.childThreadId || !ux.designTurnId || !ux.designHeadOid) return;
    decline();
    void onRunUxAction({
      action: "review_implementation",
      projectKey: item.projectKey,
      backend: item.backend,
      threadId: item.threadId,
      approval: {
        headOid: ux.headOid,
        baseOid: ux.baseOid,
        policyKey: ux.policyKey,
        childThreadId: ux.childThreadId,
        designTurnId: ux.designTurnId,
        designHeadOid: ux.designHeadOid,
      },
    });
  };

  return (
    <section className="factory-decision-card factory-ux-action-card" data-testid="factory-ux-action-card">
      <div className="factory-decision-card__eyebrow">{eyebrow}</div>
      <p className="factory-ux-action__copy">{ux.explanation}</p>
      {ux.refusal ? (
        <p className="factory-ux-action__note" role="status">{ux.refusal}</p>
      ) : null}
      {ux.preservedRef && ux.preservedHeadOid ? (
        <p className="factory-ux-action__meta">
          Preserved commits · <code>{ux.preservedRef}</code> (<code>{ux.preservedHeadOid.slice(0, 10)}</code>)
        </p>
      ) : null}
      <p className="factory-ux-action__meta">
        Policy · <code>uxReview: {ux.policy}</code> (unchanged by this action) · Head <code>{shortHead}</code>
      </p>

      {ux.kind === "pending" ? (
        <div className="factory-decision-card__actions">
          {ux.childThreadRef ? (
            <button
              type="button"
              className="button button--secondary"
              onClick={() => onOpenThread(ux.childThreadRef!)}
            >
              <ThreadIcon size={13} /> Open UX child
            </button>
          ) : null}
        </div>
      ) : null}

      {ux.kind === "restart_design" ? (
        <>
          <div className="factory-decision-card__actions">
            <button
              type="button"
              className="button button--primary"
              data-testid="factory-ux-prepare-restart"
              disabled={disabled || !ux.restartBaselineOid}
              onClick={() => openConfirm("restart")}
            >
              Prepare clean restart…
            </button>
            {ux.childThreadRef ? (
              <button
                type="button"
                className="button button--ghost"
                onClick={() => onOpenThread(ux.childThreadRef!)}
              >
                <ThreadIcon size={13} /> Open previous UX child
              </button>
            ) : null}
          </div>
          {activeConfirm === "restart" && ux.restartBaselineOid ? (
            <div className="factory-ux-action__confirm" data-testid="factory-ux-restart-confirm">
              <p>
                Restarting preserves {ux.preservedCommitCount ?? 1} existing{" "}
                {(ux.preservedCommitCount ?? 1) === 1 ? "commit" : "commits"} at <code>{shortHead}</code> under{" "}
                <code>refs/pwragent/ux-preserved/…</code>, resets <code>{branchLabel}</code> to clean baseline{" "}
                <code>{shortBaseline}</code>, and does not launch Claude or change project policy.
              </p>
              <label className="factory-ux-action__consent">
                <input
                  type="checkbox"
                  checked={restartConsented}
                  onChange={(event) => setConfirmState({
                    key: bindingKey,
                    mode: "restart",
                    restartConsented: event.target.checked,
                  })}
                />
                <span>
                  I consent to preserve existing commits at a local Git ref and reset <code>{branchLabel}</code> to{" "}
                  <code>{shortBaseline}</code>.
                </span>
              </label>
              <div className="factory-ux-action__confirm-actions">
                <button
                  type="button"
                  className="button button--primary factory-btn--sm"
                  data-testid="factory-ux-confirm-restart"
                  disabled={disabled || !restartConsented}
                  onClick={submitRestart}
                >
                  Confirm clean restart
                </button>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  data-testid="factory-ux-decline"
                  onClick={decline}
                >
                  Decline
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {ux.kind === "start_design" ? (
        <>
          <p className="factory-ux-action__meta">
            Paid child · Claude <code>{FACTORY_UX_MODEL}</code> (<code>{FACTORY_UX_REASONING_EFFORT}</code>) ·
            same-worktree subthread <code>{FACTORY_UX_TITLE}</code> · environment <code>none</code>
          </p>
          <div className="factory-decision-card__actions">
            <button
              type="button"
              className="button button--primary"
              data-testid="factory-ux-prepare-design"
              disabled={disabled}
              onClick={() => openConfirm("design")}
            >
              Approve Factory UX design…
            </button>
          </div>
          {activeConfirm === "design" ? (
            <div className="factory-ux-action__confirm" data-testid="factory-ux-design-confirm">
              <p>
                Approving launches a paid Claude <code>{FACTORY_UX_MODEL}</code>{" "}
                <code>{FACTORY_UX_REASONING_EFFORT}</code> subthread titled <code>{FACTORY_UX_TITLE}</code> in this
                worktree at <code>{shortHead}</code> (environment <code>none</code>) and asks for an upfront design
                ending with <code>FACTORY_UX_DESIGN {shortHead}</code>.
              </p>
              <div className="factory-ux-action__confirm-actions">
                <button
                  type="button"
                  className="button button--primary factory-btn--sm"
                  data-testid="factory-ux-confirm-design"
                  disabled={disabled}
                  onClick={submitDesign}
                >
                  Approve Claude UX design
                </button>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  data-testid="factory-ux-decline"
                  onClick={decline}
                >
                  Decline
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}

      {ux.kind === "review_implementation" ? (
        <>
          <p className="factory-ux-action__meta">
            Same child · <code>{ux.childThreadId}</code> · Claude <code>{FACTORY_UX_MODEL}</code> (
            <code>{FACTORY_UX_REASONING_EFFORT}</code>) · design at <code>{shortDesign}</code>
          </p>
          <div className="factory-decision-card__actions">
            <button
              type="button"
              className="button button--primary"
              data-testid="factory-ux-prepare-review"
              disabled={disabled || !ux.childThreadId || !ux.designTurnId || !ux.designHeadOid}
              onClick={() => openConfirm("review")}
            >
              Approve same-child UX review…
            </button>
            {ux.childThreadRef ? (
              <button
                type="button"
                className="button button--ghost"
                onClick={() => onOpenThread(ux.childThreadRef!)}
              >
                <ThreadIcon size={13} /> Open UX child
              </button>
            ) : null}
          </div>
          {activeConfirm === "review" ? (
            <div className="factory-ux-action__confirm" data-testid="factory-ux-review-confirm">
              <p>
                Approving sends a paid Claude <code>{FACTORY_UX_MODEL}</code>{" "}
                <code>{FACTORY_UX_REASONING_EFFORT}</code> review turn to the same child{" "}
                <code>{ux.childThreadId}</code> to verify <code>{shortHead}</code> against the upfront design at{" "}
                <code>{shortDesign}</code>, ending with <code>FACTORY_UX_CLEAR {shortHead}</code> only when clear.
              </p>
              <div className="factory-ux-action__confirm-actions">
                <button
                  type="button"
                  className="button button--primary factory-btn--sm"
                  data-testid="factory-ux-confirm-review"
                  disabled={disabled}
                  onClick={submitReview}
                >
                  Approve same-child UX review
                </button>
                <button
                  type="button"
                  className="button button--ghost factory-btn--sm"
                  data-testid="factory-ux-decline"
                  onClick={decline}
                >
                  Decline
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
