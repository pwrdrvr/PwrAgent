import { Fragment, useEffect, useId, useRef, useState } from "react";
import {
  FACTORY_UX_MODEL,
  FACTORY_UX_REASONING_EFFORT,
  type FactoryLaunchUxActionRequestPayload,
  type FactoryLaunchUxActionState,
  type FactoryLocalItem,
} from "@pwragent/shared/factory-workflow";
import { ThreadIcon } from "../../icons";
import { FactoryActionBarSlot } from "./FactoryActionBar";
import { launchUxActionBlocker, launchUxActionState } from "./factory-launch-policy";

const PREPARE = {
  restart_design: { label: "Review clean restart…", testId: "factory-ux-prepare-restart" },
  start_design: { label: "Request UX design…", testId: "factory-ux-prepare-design" },
  review_implementation: { label: "Request UX review…", testId: "factory-ux-prepare-review" },
} as const;

const CONFIRM = {
  restart_design: { label: "Restart branch", testId: "factory-ux-confirm-restart" },
  start_design: { label: "Approve UX design", testId: "factory-ux-confirm-design" },
  review_implementation: { label: "Approve UX review", testId: "factory-ux-confirm-review" },
} as const;

function eyebrowFor(ux: FactoryLaunchUxActionState): string {
  switch (ux.kind) {
    case "restart_design":
      return "UX design · Clean restart needed";
    case "start_design":
      return "UX design · Needs your approval";
    case "review_implementation":
      return "UX review · Needs your approval";
    case "pending":
      return `${ux.designHeadOid ? "UX review" : "UX design"} · ${ux.stalled ? "Stopped" : "Running"}`;
  }
}

/** The exact request the operator confirms, or undefined while the evidence it binds is incomplete. */
function requestFor(item: FactoryLocalItem, ux: FactoryLaunchUxActionState): FactoryLaunchUxActionRequestPayload | undefined {
  const target = { projectKey: item.projectKey, backend: item.backend, threadId: item.threadId };
  const binding = { headOid: ux.headOid, baseOid: ux.baseOid, policyKey: ux.policyKey };
  switch (ux.kind) {
    case "restart_design":
      return ux.restartBaselineOid
        ? { action: "restart_baseline", ...target, restartConsent: { ...binding, baselineOid: ux.restartBaselineOid } }
        : undefined;
    case "start_design":
      return { action: "start_design", ...target, approval: binding };
    case "review_implementation":
      return ux.childThreadId && ux.designTurnId && ux.designHeadOid
        ? {
            action: "review_implementation",
            ...target,
            approval: {
              ...binding,
              childThreadId: ux.childThreadId,
              designTurnId: ux.designTurnId,
              designHeadOid: ux.designHeadOid,
            },
          }
        : undefined;
    case "pending":
      return undefined;
  }
}

export function FactoryLaunchUxActionCard(props: {
  item: FactoryLocalItem;
  busy?: boolean;
  canApprove?: boolean;
  onOpenThread: (threadRef: string) => void;
  onRunUxAction?: (request: FactoryLaunchUxActionRequestPayload) => Promise<void> | void;
}) {
  const { item, busy, canApprove, onOpenThread, onRunUxAction } = props;
  const ux = launchUxActionState(item);
  // Consent covers exactly what the operator read. Any change to it closes the confirmation.
  const bindingKey = ux
    ? [item.threadRef, ux.kind, ux.headOid, ux.baseOid, ux.policyKey, ux.restartBaselineOid, ux.childThreadId, ux.designTurnId].join(":")
    : "";
  const [confirmation, setConfirmation] = useState<{ key: string; consented: boolean }>();
  const open = Boolean(ux) && confirmation?.key === bindingKey;
  const consented = open && Boolean(confirmation?.consented);
  const titleId = useId();
  const cardRef = useRef<HTMLElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const prepareRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open === wasOpen.current) return;
    wasOpen.current = open;
    // Opening and closing both remove the focused button. Move focus only when it was lost that way.
    if (document.activeElement && document.activeElement !== document.body) return;
    const prepare = prepareRef.current;
    (open ? confirmRef.current : prepare && !prepare.disabled ? prepare : cardRef.current)?.focus();
  }, [open]);

  if (!ux) return null;

  const eyebrow = eyebrowFor(ux);
  const request = requestFor(item, ux);
  const blocker = launchUxActionBlocker(item);
  const disabled = Boolean(busy || canApprove === false || !onRunUxAction || !request || blocker);
  const shortHead = ux.headOid.slice(0, 10);
  const shortBaseline = ux.restartBaselineOid?.slice(0, 10);
  const shortDesign = ux.designHeadOid?.slice(0, 10);
  const branch = <code>{item.branch ?? "this branch"}</code>;
  const count = ux.preservedCommitCount;
  const commits = count === undefined ? "existing commits" : count === 1 ? "1 commit" : `${count} commits`;

  const submit = () => {
    if (!onRunUxAction || !request || (ux.kind === "restart_design" && !consented)) return;
    setConfirmation(undefined);
    void onRunUxAction(request);
  };

  return (
    <section
      ref={cardRef}
      className="factory-decision-card factory-ux-action"
      aria-label={eyebrow}
      tabIndex={-1}
      data-testid="factory-ux-action-card"
    >
      <div className="factory-decision-card__eyebrow">{eyebrow}</div>
      <p className="factory-ux-action__copy">{ux.explanation}</p>
      {ux.refusal ? <p className="factory-ux-action__note">{ux.refusal}</p> : null}
      {ux.preservedRef && ux.preservedHeadOid ? (
        <p className="factory-ux-action__meta">
          Earlier commits are kept at <code>{ux.preservedRef}</code> (<code>{ux.preservedHeadOid.slice(0, 10)}</code>).
        </p>
      ) : null}
      {ux.kind !== "pending" ? (
        <p className="factory-ux-action__meta">
          Project policy is UX review: {ux.policy}. This action does not change it.
        </p>
      ) : null}

      {open && ux.kind !== "pending" ? (
        <div
          ref={confirmRef}
          className="factory-ux-action__confirm"
          role="group"
          aria-labelledby={titleId}
          tabIndex={-1}
          data-testid="factory-ux-confirm"
        >
          {ux.kind === "restart_design" ? (
            <>
              <strong id={titleId}>Restart {branch} from <code>{shortBaseline}</code>?</strong>
              <ul>
                <li>{commits} up to <code>{shortHead}</code> leave the branch. A local Git ref under <code>refs/pwragent/ux-preserved/</code> keeps them.</li>
                <li>Claude does not start. You approve the UX design separately.</li>
              </ul>
              <label className="factory-ux-action__consent">
                <input
                  type="checkbox"
                  checked={consented}
                  onChange={(event) => setConfirmation({ key: bindingKey, consented: event.target.checked })}
                />
                <span>Take {commits} off {branch} and keep them at the local ref.</span>
              </label>
            </>
          ) : ux.kind === "start_design" ? (
            <>
              <strong id={titleId}>Start a paid Claude turn for the UX design?</strong>
              <ul>
                <li><code>{FACTORY_UX_MODEL}</code> at {FACTORY_UX_REASONING_EFFORT} effort, in a new subthread of this worktree at <code>{shortHead}</code>.</li>
                <li>Claude is asked to design only, without editing files.</li>
                <li>The same subthread reviews the implementation later. That turn needs its own approval.</li>
              </ul>
            </>
          ) : (
            <>
              <strong id={titleId}>Start a paid Claude turn for the UX review?</strong>
              <ul>
                <li><code>{FACTORY_UX_MODEL}</code> at {FACTORY_UX_REASONING_EFFORT} effort, in the subthread that wrote the design at <code>{shortDesign}</code>.</li>
                <li>It clears <code>{shortHead}</code> or reports what to fix. Later UI changes need another review.</li>
              </ul>
            </>
          )}
        </div>
      ) : null}

      {blocker ? <p className="factory-ux-action__note" role="status">{blocker}</p> : null}

      <FactoryActionBarSlot>
        {/* One row for both states, so the pinned bar keeps it before the thread actions. */}
        <div className="factory-decision-card__actions" data-testid="factory-ux-actions">
          {/* Keys keep React from turning the focused request button into the approval button. */}
          {ux.kind !== "pending" && open ? (
            <Fragment key="confirm">
              <button
                type="button"
                className={`button ${ux.kind === "restart_design" ? "button--danger" : "button--primary"}`}
                data-testid={CONFIRM[ux.kind].testId}
                disabled={disabled || (ux.kind === "restart_design" && !consented)}
                onClick={(event) => {
                  // The pinned bar puts this under the pointer. The second click of a double-click is not an approval.
                  if (event.detail <= 1) submit();
                }}
              >
                {CONFIRM[ux.kind].label}
              </button>
              <button
                type="button"
                className="button button--ghost"
                data-testid="factory-ux-decline"
                onClick={() => setConfirmation(undefined)}
              >
                Cancel
              </button>
            </Fragment>
          ) : (
            <Fragment key="request">
              {ux.kind !== "pending" ? (
                <button
                  ref={prepareRef}
                  type="button"
                  className="button button--primary"
                  data-testid={PREPARE[ux.kind].testId}
                  disabled={disabled}
                  onClick={() => setConfirmation({ key: bindingKey, consented: false })}
                >
                  {PREPARE[ux.kind].label}
                </button>
              ) : null}
              {ux.childThreadRef ? (
                <button
                  type="button"
                  className={`button ${ux.stalled ? "button--primary" : "button--ghost"}`}
                  onClick={() => onOpenThread(ux.childThreadRef!)}
                >
                  <ThreadIcon size={13} /> Open UX thread
                </button>
              ) : null}
            </Fragment>
          )}
        </div>
      </FactoryActionBarSlot>
    </section>
  );
}
